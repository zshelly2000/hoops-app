/*
 * Rundown eval: regenerate editions for real past sessions WITHOUT writing.
 *
 * Reads production data (read-only), runs the current engine + editor, and
 * writes a side-by-side report: the edition stored in the DB vs. the new one,
 * plus the mechanical rule checks. Use it before shipping any change to the
 * prompt, the model, or a detector.
 *
 *   npx tsx scripts/rundown-eval.ts --recent 5
 *   npx tsx scripts/rundown-eval.ts <session_id> [<session_id> ...]
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ANTHROPIC_API_KEY
 * in .env.local. Costs one Claude call per session. Never writes to Supabase.
 * Reports go to scripts/_eval/ (gitignored).
 */
import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { buildRundownInput } from '@/lib/rundown/engine'
import { EDITOR_MODEL, generateEdition } from '@/lib/rundown/editor'
import { checkEdition } from '@/lib/rundown/checks'

const SAC_UNIVERSE = '5ac00000-0000-4000-8000-000000000001'

function loadEnv(file: string) {
  if (!fs.existsSync(file)) return
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, '')
  }
}

async function main() {
  loadEnv(path.join(process.cwd(), '.env.local'))
  const args = process.argv.slice(2)
  const universeId = process.env.RUNDOWN_EVAL_UNIVERSE ?? SAC_UNIVERSE
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  })

  let sessionIds = args.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a))
  const recentIdx = args.indexOf('--recent')
  if (recentIdx >= 0) {
    const n = Number(args[recentIdx + 1] ?? 5)
    const { data, error } = await db
      .from('sessions')
      .select('id')
      .eq('universe_id', universeId)
      .eq('is_complete', true)
      .order('session_date', { ascending: false })
      .limit(n)
    if (error) throw error
    sessionIds = (data ?? []).map((s) => s.id as string)
  }
  if (sessionIds.length === 0) {
    console.error('Usage: npx tsx scripts/rundown-eval.ts --recent 5 | <session_id> ...')
    process.exit(1)
  }

  const out: string[] = [`# Rundown eval: ${new Date().toISOString()}`, '', `Model: ${EDITOR_MODEL}`, '']
  let failures = 0

  for (const id of sessionIds) {
    const input = await buildRundownInput(db, universeId, id)
    if (input.status !== 'ok') {
      out.push(`## ${id}`, '', `Skipped: ${input.status}`, '')
      continue
    }

    const { data: stored } = await db
      .from('narratives')
      .select('headline,body,is_lead,priority,narrative_type')
      .eq('universe_id', universeId)
      .eq('session_id', id)
      .order('priority', { ascending: false })

    const started = Date.now()
    const result = await generateEdition(input.slate, input.substance, input.session)
    const seconds = ((Date.now() - started) / 1000).toFixed(1)

    out.push(
      `## ${input.session.session_date} (${id})`,
      '',
      `${input.substance.games_tonight} games, ${input.slate.length} candidates, cap ${input.cap}. ` +
        `Editor: ${seconds}s` +
        (result.usage ? `, ${result.usage.input_tokens} in / ${result.usage.output_tokens} out tokens` : '') +
        (result.servedBy && result.servedBy !== EDITOR_MODEL ? `, served by ${result.servedBy}` : ''),
      '',
      '### Stored edition',
      '',
      ...(stored ?? []).map((n) => `- **${n.is_lead ? 'LEAD ' : ''}${n.headline}** (${n.narrative_type}): ${n.body}`),
      '',
      '### New edition',
      '',
    )

    if (!result.edition) {
      failures++
      out.push(`FAILED: ${result.failure}`, '')
      continue
    }
    const e = result.edition
    if (e.standfirst) out.push(`_${e.standfirst}_`, '')
    out.push(`- **LEAD ${e.lead.headline}** (${e.lead.type}): ${e.lead.body}`)
    for (const s of e.secondaries) out.push(`- **${s.headline}** (${s.type}): ${s.body}`)

    const check = checkEdition(e, input.cap)
    out.push('', check.ok ? 'Checks: all passed' : `Checks:\n${check.problems.map((p) => `- ${p}`).join('\n')}`, '')
    console.log(`${input.session.session_date}: ${seconds}s, ${check.ok ? 'checks pass' : `${check.problems.length} check problem(s)`}`)
  }

  const dir = path.join(process.cwd(), 'scripts', '_eval')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rundown-${new Date().toISOString().replace(/[:.]/g, '-')}.md`)
  fs.writeFileSync(file, out.join('\n'))
  console.log(`Report: ${file}`)
  if (failures > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
