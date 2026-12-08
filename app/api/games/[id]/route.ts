export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { requireUniverse } from '@/lib/universe'

const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' }

export async function DELETE(_req: Request, props: { params: Promise<{ id: string }> }) {
  const params = await props.params
  const gate = await requireUniverse()
  if (!gate.ctx) return gate.error
  const universeId = gate.ctx.universeId

  const { data, error } = await supabaseAdmin
    .from('games')
    .delete()
    .eq('universe_id', universeId)
    .eq('id', params.id)
    .select('id, session_id')

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500, headers: NO_CACHE })
  }

  const rows = data as unknown as { id: string; session_id: string }[]
  if (!rows || rows.length === 0) {
    return NextResponse.json({ error: 'Game not found' }, { status: 404, headers: NO_CACHE })
  }

  // Auto-delete the session if it now has no remaining games.
  // Flow: game deleted → check remaining count → delete session if zero.
  // The game_players rows are cascade-deleted by the DB (ON DELETE CASCADE on game_id).
  const sessionId = rows[0].session_id
  const { data: remaining, error: remainErr } = await supabase
    .from('games')
    .select('id')
    .eq('universe_id', universeId)
    .eq('session_id', sessionId)
    .limit(1)

  // Only delete the session when the check query succeeded AND confirmed zero games remain.
  // If the check errors (remainErr != null), leave the session — the sessions list query
  // uses games!inner which already filters empty sessions out of the display.
  if (!remainErr && remaining !== null && (remaining as { id: string }[]).length === 0) {
    // Check if the session was complete before deleting it
    const { data: sess } = await supabase
      .from('sessions')
      .select('id, is_complete')
      .eq('universe_id', universeId)
      .eq('id', sessionId)
      .single()

    // Best-effort — if this fails the game is still deleted; don't surface the error
    await supabaseAdmin.from('sessions').delete().eq('universe_id', universeId).eq('id', sessionId)

    // If the deleted session was complete, find the previous complete session so the
    // client can trigger narrative regeneration directly from the browser.
    // We return its ID in the response rather than firing a server-side fetch —
    // server-side fire-and-forget is killed when the response is sent on Vercel.
    if ((sess as unknown as { is_complete: boolean } | null)?.is_complete) {
      const { data: prevSession } = await supabase
        .from('sessions')
        .select('id')
        .eq('universe_id', universeId)
        .eq('is_complete', true)
        .neq('id', sessionId)
        .order('session_date', { ascending: false })
        .limit(1)
        .single()

      if (prevSession) {
        return NextResponse.json(
          { prev_session_id: (prevSession as unknown as { id: string }).id },
          { status: 200, headers: NO_CACHE },
        )
      }
    }
  }

  return NextResponse.json({}, { status: 200, headers: NO_CACHE })
}
