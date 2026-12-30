import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { CORS_HEADERS, jsonResp, buildPrompt, responseText } from '../_shared/coach-context.ts'

const TASK_PROMPT = `Given the athlete's training history, daily logs, and today's session, return a JSON object with a session brief and per-exercise suggestions.

Factor in daily logs only when they signal a real problem (sleep under 6h, illness, heavy physical work the day before, knee pain). Otherwise ignore them and progress normally.

Weight targets: for each weighted exercise, suggest the load the athlete can realistically lift for the target reps with about 1–2 reps in reserve — a small step beyond the best recent working set, not a repeat of the last session by default. Base it on the BEST recent working sets (and trends across several sessions), not just the most recent one. Only repeat or lower the weight when there is a concrete reason (reps fell, a grind note, pain, bad sleep), and name that reason in the note. For exercises with no history, estimate from related lifts in the history instead of defaulting to a beginner weight.

Units matter: "kg" means the total load (barbell or machine stack); "kg/arm" means the weight of EACH dumbbell. Barbell (BB) and dumbbell (DB) versions of a lift are separate exercises with separate histories — never copy a number from one to the other. When estimating one from the other, convert: a BB load is roughly 1.6–1.8× the per-hand DB weight, and a per-hand DB weight is roughly 55–60% of half the BB load.

Return an entry for EVERY listed exercise id, exactly as written.

Each weighted exercise lists its load step: the weight must be a multiple of that step (e.g. step 2.5 → 40 or 42.5, never 41).

The app pre-fills the first set with your "weight" and "reps", and shows the note next to it, so they must agree: if the note names today's target it must be exactly weight×reps from the same entry. Numbers from earlier sessions are fine only when clearly marked as past ("last time 40×5").

Session brief: 2–3 sentences, plain text, no markdown, max 80 words. Include today's priority lifts, one technical focus, and any recovery consideration from recent logs.

Respond ONLY with valid JSON and nothing else — no markdown fences, no explanation:
{
  "brief": "...",
  "exercises": {
    "<exercise_id>": { "weight": number_or_null, "reps": number, "note": "one short concrete sentence; any target it names equals weight×reps above" },
    ...
  }
}`

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: CORS_HEADERS })
  }

  try {
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) return jsonResp({ error: 'Unauthorized' }, 401)

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )

    const { data: { user }, error: authErr } = await supabase.auth.getUser()
    if (authErr || !user) return jsonResp({ error: 'Unauthorized' }, 401)

    const body = await req.json()
    const { type, exercises, rich_logs, body_comp } = body as {
      type: string;
      exercises: { id: string; name: string; unit: string; step?: number | null }[];
      rich_logs?: { date: string; notes?: string; activity?: unknown }[];
      body_comp?: BodyComp | null;
    }
    if (!type || !exercises?.length) return jsonResp({ error: 'Missing type or exercises' }, 400)

    // Fetch all context in parallel:
    // - recent sessions: all types, last 8 weeks, with sets (cross-type context)
    // - prev type session: the most recent session of this type regardless of date (fallback)
    // - supabase daily logs: last 30 days
    const historyStart = daysAgo(56)
    const thirtyDaysAgo = daysAgo(30)
    const [profileRes, allSessionsRes, recentSessionsRes, prevTypeSessionRes, dailyLogsRes] = await Promise.all([
      supabase
        .from('user_profiles')
        .select('display_name, ai_context')
        .eq('user_id', user.id)
        .maybeSingle(),
      supabase
        .from('sessions')
        .select('date, type, notes')
        .order('date', { ascending: false })
        .limit(15),
      supabase
        .from('sessions')
        .select('date, type, notes, sets(exercise_id, weight, weight_l, weight_r, reps, notes)')
        .gte('date', historyStart)
        .order('date', { ascending: false }),
      supabase
        .from('sessions')
        .select('date, type, notes, sets(exercise_id, weight, weight_l, weight_r, reps, notes)')
        .eq('type', type)
        .order('date', { ascending: false })
        .limit(1),
      supabase
        .from('daily_logs')
        .select('date, sleep_hours, activity')
        .gte('date', thirtyDaysAgo)
        .order('date', { ascending: false }),
    ])

    const profile = profileRes.data
    const name = profile?.display_name ?? 'the athlete'

    const systemPrompt = buildPrompt(TASK_PROMPT, profile?.ai_context)

    // Format recent sessions (context for the brief)
    const allSessions = allSessionsRes.data ?? []
    const sessionListText = allSessions.length === 0
      ? 'No previous sessions.'
      : allSessions.map(s => {
          const d = new Date(s.date).toLocaleDateString('en-GB')
          return s.notes ? `${d}: ${s.type} — ${s.notes}` : `${d}: ${s.type}`
        }).join('\n')

    // Format Supabase daily logs (last 30 days)
    const sbDailyLogs = dailyLogsRes.data ?? []
    const sbLogText = sbDailyLogs
      .filter(l => l.sleep_hours != null || l.activity)
      .map(l => {
        const d = new Date(l.date + 'T12:00:00').toLocaleDateString('en-GB')
        const parts: string[] = []
        if (l.sleep_hours != null) parts.push(`${l.sleep_hours}h sleep`)
        if (l.activity) parts.push(l.activity)
        return `${d}: ${parts.join(' — ')}`
      }).join('\n')

    // Format rich daily logs passed from client (imported logs with notes + structured activity)
    const richLogText = (rich_logs ?? []).map(l => {
      const d = new Date(l.date).toLocaleDateString('en-GB')
      const activity = l.activity && typeof l.activity === 'object'
        ? Object.entries(l.activity as Record<string, unknown>)
            .map(([k, v]) => `${k}:${v}`)
            .join(', ')
        : String(l.activity ?? '')
      const notes = l.notes ? l.notes.replace(/\n/g, ' ') : ''
      return `${d}: ${notes}${activity ? ` [${activity}]` : ''}`
    }).join('\n')

    const dailyLogText = [sbLogText, richLogText].filter(Boolean).join('\n')

    // Merge recent sessions (last 8 weeks, all types) with previous session of this type
    // Deduplicate by date string to avoid counting the same session twice
    const recentSessions = recentSessionsRes.data ?? []
    const prevTypeSessions = prevTypeSessionRes.data ?? []
    const seenDates = new Set(recentSessions.map((s: any) => s.date))
    const mergedSessions: any[] = [
      ...recentSessions,
      ...prevTypeSessions.filter((s: any) => !seenDates.has(s.date)),
    ].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())

    // Build per-exercise history: max weight/reps set per exercise per session
    const exerciseHistory: Record<string, string[]> = {}
    for (const sess of mergedSessions) {
      const d = new Date(sess.date).toLocaleDateString('en-GB')
      const sessionType = sess.type ?? type
      // Group sets by exercise, build full set list
      const setsByEx: Record<string, any[]> = {}
      for (const set of (sess.sets as any[]) ?? []) {
        if (!setsByEx[set.exercise_id]) setsByEx[set.exercise_id] = []
        setsByEx[set.exercise_id].push(set)
      }
      const sessNote = sess.notes ? ` [${sess.notes}]` : ''
      for (const [exId, sets] of Object.entries(setsByEx)) {
        if (!exerciseHistory[exId]) exerciseHistory[exId] = []
        const exUnit = exercises.find(e => e.id === exId)?.unit ?? 'BW'
        const isBW = !exUnit || exUnit === 'BW' || exUnit === 'sec'
        // Format all sets: "80×5, 80×5, 77.5×4" or "12, 10, 9 reps"
        const setsStr = sets.map(s => {
          const w = s.weight_l != null ? `${s.weight_l}/${s.weight_r}` : s.weight != null ? `${s.weight}` : null
          if (exUnit === 'sec') return `${s.reps}s`
          if (isBW) return `${s.reps}`
          return w ? `${w}×${s.reps}` : `${s.reps}`
        }).join(', ')
        const unit = isBW ? (exUnit === 'sec' ? '' : ' reps') : ` ${exUnit}`
        const setNote = sets.some(s => s.notes) ? ` (${sets.map(s => s.notes).filter(Boolean).join('; ')})` : ''
        exerciseHistory[exId].push(`${d}[${sessionType}]: ${setsStr}${unit}${setNote}${sessNote}`)
      }
    }

    const exerciseLines = exercises
      .map(ex => {
        const stepLabel = ex.step ? `, step ${ex.step}` : ''
        const unitLabel = ex.unit === 'sec' ? ' [timed, reps=seconds]' : ex.unit === 'BW' ? ' [bodyweight]'
          : ex.unit === 'kg/arm' ? ` [kg/arm = per dumbbell${stepLabel}]` : ` [${ex.unit}${stepLabel}]`
        const hist = exerciseHistory[ex.id]
        return hist?.length
          ? `${ex.id} (${ex.name}${unitLabel}): ${hist.join(' | ')}`
          : `${ex.id} (${ex.name}${unitLabel}): no history`
      })
      .join('\n')

    const bodyCompText = formatBodyComp(body_comp)

    const today = new Date().toLocaleDateString('en-GB')
    const userMessage =
      `Today: ${today}. Athlete: ${name}. Session type: ${type}.

Recent sessions (last 15, all types):
${sessionListText}
${dailyLogText ? `\nDaily logs (last 30 days):\n${dailyLogText}\n` : ''}
${bodyCompText ? `${bodyCompText}\n\n` : ''}Exercise history (all sets per session shown as "weight×reps, weight×reps"; last 8 weeks all types + previous ${type} session; date[type] — use cross-type data for sibling movements):
${exerciseLines}

Generate the session brief and per-exercise suggestions for all listed exercises.`

    const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY not set')

    const aiResp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        thinking: { type: 'between_tools' }, // short JSON replies, no tools — thinking off
        max_tokens: 4000,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      }),
    })

    if (!aiResp.ok) {
      const errText = await aiResp.text()
      throw new Error(`Anthropic API error ${aiResp.status}: ${errText}`)
    }

    const aiData = await aiResp.json()
    const rawText: string = responseText(aiData) || '{}'
    const stripped = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim()
    const cleaned = stripped.replace(/("(?:[^"\\]|\\.)*")/g, (m) =>
      m.replace(/\n/g, '\\n').replace(/\r/g, '\\r')
    )

    let result: { brief: string; exercises: Record<string, unknown> }
    try {
      result = JSON.parse(cleaned)
    } catch {
      const match = cleaned.match(/\{[\s\S]*\}/)
      try {
        result = match ? JSON.parse(match[0]) : { brief: '', exercises: {} }
      } catch {
        result = { brief: '', exercises: {} }
      }
    }

    // Snap suggested loads to each exercise's step so the pre-filled first set is loadable
    for (const ex of exercises) {
      const sug = result.exercises?.[ex.id] as { weight?: number | null } | undefined
      if (sug && typeof sug.weight === 'number' && ex.step) {
        sug.weight = Math.round(Math.round(sug.weight / ex.step) * ex.step * 100) / 100
      }
    }

    return jsonResp(result)
  } catch (err) {
    console.error('session-coach error:', err)
    return jsonResp({ error: String(err) }, 500)
  }
})

function daysAgo(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return d.toISOString().slice(0, 10)
}

// ── Body composition (optional, sent by the client) ──────────────────────────

type BodyPoint = { v?: number | null; date?: string; n?: number }
type BodyComp = {
  latest?: Record<string, BodyPoint>
  trend?: Record<string, { d14?: number | null; d28?: number | null }>
  status?: Record<string, { v?: number; target?: number; diff?: number; state?: string; after_plan_end?: boolean }>
}

const BODY_LABELS: Record<string, [string, string]> = {
  waist_cm: ['Waist', 'cm'],
  weight_kg: ['Weight (7-day avg)', 'kg'],
  suprailiac_mm: ['Suprailiac skinfold', 'mm'],
  abdominal_mm: ['Abdominal skinfold', 'mm'],
  chest_mm: ['Chest skinfold', 'mm'],
  triceps_mm: ['Triceps skinfold', 'mm'],
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const signed = (v: number) => `${v > 0 ? '+' : ''}${Math.round(v * 100) / 100}`

/** Compact text block for the prompt, or '' when there is no usable body-comp data. */
function formatBodyComp(bc: BodyComp | null | undefined): string {
  if (!bc || typeof bc !== 'object' || !bc.latest || typeof bc.latest !== 'object') return ''
  const lines: string[] = []
  for (const [key, [label, unit]] of Object.entries(BODY_LABELS)) {
    const latest = key === 'weight_kg' ? (bc.latest.weight_avg7_kg ?? bc.latest.weight_kg) : bc.latest[key]
    const v = num(latest?.v)
    if (v == null) continue
    const date = typeof latest?.date === 'string' ? latest.date.slice(0, 10) : '?'
    const parts = [`${label}: ${v} ${unit} (${date})`]
    const tr = bc.trend?.[key]
    const d14 = num(tr?.d14), d28 = num(tr?.d28)
    if (d14 != null || d28 != null) {
      parts.push(`change ${[d14 != null ? `14d ${signed(d14)}` : '', d28 != null ? `28d ${signed(d28)}` : ''].filter(Boolean).join(', ')}`)
    }
    const st = bc.status?.[key]
    const tgt = num(st?.target), diff = num(st?.diff)
    if (tgt != null && diff != null && typeof st?.state === 'string') {
      parts.push(`plan target ${tgt}${st.after_plan_end ? ' (final)' : ''} → ${st.state.slice(0, 20)} (${signed(diff)})`)
    }
    lines.push(`- ${parts.join('; ')}`)
  }
  if (!lines.length) return ''
  return `Body composition (fat-loss cut; lower is better for all; no scale body-fat %):
${lines.join('\n')}
User is in a moderate deficit (~0.5 kg/week); preserve strength, keep volume slightly conservative, prioritise recovery.`
}
