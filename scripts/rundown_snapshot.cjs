#!/usr/bin/env node
/*
 * rundown_snapshot.cjs — bulletproof per-session narrative backup/restore for tests
 * that run the REAL generate route against the LIVE production DB.
 *
 * Why this exists: an earlier test reused ONE backup file across three sessions and
 * clobbered a session's original edition. This tool makes that impossible by design:
 *   1. Every snapshot is written to its OWN session-id-named file. Paths are never
 *      shared across sessions, so one backup can never overwrite another's.
 *   2. backup REFUSES to overwrite an existing snapshot (use --force only to refresh a
 *      snapshot you are sure you no longer need).
 *   3. restore re-reads the table afterward and BYTE-COMPARES it against the snapshot,
 *      reporting VERIFIED or MISMATCH — a session isn't "restored" until bytes match.
 *
 * Usage (run from the hoops-app project root):
 *   node scripts/rundown_snapshot.cjs backup  <session_id> [--force]
 *   node scripts/rundown_snapshot.cjs restore <session_id>
 *   node scripts/rundown_snapshot.cjs verify  <session_id>   # compare DB vs snapshot, no writes
 *   node scripts/rundown_snapshot.cjs list
 *
 * Snapshots live in scripts/_snapshots/ (gitignored-by-convention; do not commit).
 */
const fs = require('fs')
const path = require('path')
const { createClient } = require('@supabase/supabase-js')

const ROOT = path.resolve(__dirname, '..')
const SNAP_DIR = path.join(__dirname, '_snapshots')

// Load .env.local from the project root.
for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/)
  if (m) process.env[m[1]] = m[2]
}
const sb = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } },
)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function snapPath(sessionId) {
  if (!UUID_RE.test(sessionId)) throw new Error(`refusing: "${sessionId}" is not a session UUID`)
  return path.join(SNAP_DIR, `narratives_${sessionId}.json`)
}

// Stable serialization for byte-comparison: sort rows by id, sort object keys.
function canonical(rows) {
  const sortKeys = (v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : Array.isArray(v) ? v.map(sortKeys) : v
  return JSON.stringify([...rows].sort((a, b) => String(a.id).localeCompare(String(b.id))).map(sortKeys))
}

async function fetchRows(sessionId) {
  const { data, error } = await sb.from('narratives').select('*').eq('session_id', sessionId)
  if (error) throw error
  return data
}

async function backup(sessionId, force) {
  fs.mkdirSync(SNAP_DIR, { recursive: true })
  const p = snapPath(sessionId)
  if (fs.existsSync(p) && !force) {
    console.error(`ABORT: snapshot already exists → ${path.relative(ROOT, p)}\n` +
      `  A snapshot for this session is already saved; not overwriting (this is the\n` +
      `  anti-clobber guard). Pass --force only if you are certain you want to replace it.`)
    process.exit(1)
  }
  const rows = await fetchRows(sessionId)
  fs.writeFileSync(p, JSON.stringify(rows, null, 2))
  console.log(`backed up ${rows.length} rows → ${path.relative(ROOT, p)}`)
}

async function restore(sessionId) {
  const p = snapPath(sessionId)
  if (!fs.existsSync(p)) { console.error(`ABORT: no snapshot at ${path.relative(ROOT, p)}`); process.exit(1) }
  const rows = JSON.parse(fs.readFileSync(p, 'utf8'))
  await sb.from('narratives').delete().eq('session_id', sessionId)
  if (rows.length) {
    const { error } = await sb.from('narratives').insert(rows)
    if (error) throw error
  }
  // Byte-verify: re-read and compare against the snapshot.
  const after = await fetchRows(sessionId)
  const ok = canonical(after) === canonical(rows)
  console.log(`restored ${rows.length} rows → ${ok ? 'VERIFIED byte-match ✓' : 'MISMATCH ✗ — DB does NOT match snapshot'}`)
  if (!ok) process.exit(1)
}

async function verify(sessionId) {
  const p = snapPath(sessionId)
  if (!fs.existsSync(p)) { console.error(`no snapshot at ${path.relative(ROOT, p)}`); process.exit(1) }
  const snap = JSON.parse(fs.readFileSync(p, 'utf8'))
  const live = await fetchRows(sessionId)
  console.log(canonical(live) === canonical(snap) ? 'MATCH ✓ (DB == snapshot)' : 'DIFFERS ✗ (DB != snapshot)')
}

function list() {
  if (!fs.existsSync(SNAP_DIR)) return console.log('(no snapshots)')
  for (const f of fs.readdirSync(SNAP_DIR).filter((f) => f.endsWith('.json'))) {
    const n = JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), 'utf8')).length
    console.log(`  ${f}  (${n} rows)`)
  }
}

const [cmd, sid] = process.argv.slice(2)
const force = process.argv.includes('--force')
;(async () => {
  try {
    if (cmd === 'backup') await backup(sid, force)
    else if (cmd === 'restore') await restore(sid)
    else if (cmd === 'verify') await verify(sid)
    else if (cmd === 'list') list()
    else console.log('usage: backup|restore|verify <session_id> | list')
  } catch (e) { console.error('ERROR:', e.message); process.exit(1) }
})()
