export const dynamic = 'force-dynamic'
export const revalidate = 0
export const maxDuration = 60

import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { requireUniverse } from '@/lib/universe'
import { buildRundownInput } from '@/lib/rundown/engine'
import { buildFallbackEdition, editionToRows, generateEdition } from '@/lib/rundown/editor'

// POST { session_id } → builds the session's Rundown and replaces its
// narratives rows. Called by the BROWSER after End Session (never server-side
// fire-and-forget: Vercel kills it).
//
// The engine (lib/rundown/engine.ts) finds the night's storylines; the editor
// (lib/rundown/editor.ts) writes them up in one Claude call. Use
// scripts/rundown-eval.ts to try prompt or model changes without writing.

const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' }

export async function POST(request: Request) {
  const gate = await requireUniverse()
  if (!gate.ctx) return gate.error
  const universeId = gate.ctx.universeId

  try {
    const { session_id } = (await request.json()) as { session_id?: string }
    if (!session_id) {
      return NextResponse.json({ error: 'session_id required' }, { status: 400, headers: NO_CACHE })
    }

    const input = await buildRundownInput(supabase, universeId, session_id)
    if (input.status === 'not_found') {
      return NextResponse.json({ error: 'Session not found' }, { status: 404, headers: NO_CACHE })
    }
    if (input.status === 'no_games' || input.slate.length === 0) {
      return NextResponse.json({ success: true, narratives_generated: 0 }, { status: 200, headers: NO_CACHE })
    }

    // If the editor call fails, write a plain slate-built recap instead: an
    // empty Rundown is the worst outcome for a "read it right after" feature.
    const result = await generateEdition(input.slate, input.substance, input.session)
    let edition = result.edition
    if (!edition) {
      console.error(`[rundown] editor failed (${result.failure}); writing slate-based recap fallback`)
      edition = buildFallbackEdition(input.candidates)
    }
    const rows = edition
      ? editionToRows(edition, input.candidates, input.playerMap, input.cap, universeId, session_id)
      : []

    // Only replace the edition when there is something to write, so a failure
    // never wipes a good existing edition.
    if (rows.length > 0) {
      await supabaseAdmin.from('narratives').delete().eq('universe_id', universeId).eq('session_id', session_id)
      await supabaseAdmin.from('narratives').insert(rows)
    }

    return NextResponse.json(
      { success: true, narratives_generated: rows.length },
      { status: 200, headers: NO_CACHE },
    )
  } catch (err) {
    // Narrative generation must never crash anything.
    console.error('[rundown] generation error', err)
    return NextResponse.json({ success: true, narratives_generated: 0 }, { status: 200, headers: NO_CACHE })
  }
}
