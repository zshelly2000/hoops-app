export const dynamic = 'force-dynamic'
export const revalidate = 0

import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { requireUniverse } from '@/lib/universe'
import {
  UNLOCK_TRACK_MAX_GAMES,
  buildUnlockTrack,
  countUnlockProgress,
  isYoungUniverse,
  type UnlockLogRow,
  type UnlocksResponse,
} from '@/lib/unlocks'

const NO_CACHE = { 'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate' }

const PAGE = 1000 // PostgREST max rows per request

export async function GET() {
  const gate = await requireUniverse()
  if (!gate.ctx) return gate.error
  const universeId = gate.ctx.universeId

  // Sessions with at least one game (same rule as the sessions list), and games.
  const [sessionsRes, gamesRes] = await Promise.all([
    supabase
      .from('sessions')
      .select('id, games!inner(id)', { count: 'exact', head: true })
      .eq('universe_id', universeId),
    supabase
      .from('games')
      .select('id', { count: 'exact', head: true })
      .eq('universe_id', universeId),
  ])
  const error = sessionsRes.error ?? gamesRes.error
  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500, headers: NO_CACHE })
  }
  const sessions = sessionsRes.count ?? 0
  const games = gamesRes.count ?? 0

  // Small universes only: one row per player per game, paged past the row cap.
  let rows: UnlockLogRow[] | null = null
  if (games < UNLOCK_TRACK_MAX_GAMES) {
    rows = []
    for (let from = 0; ; from += PAGE) {
      const { data, error: logError } = await supabase
        .from('game_players')
        .select('game_id, player_id, team')
        .eq('universe_id', universeId)
        .order('id')
        .range(from, from + PAGE - 1)
      if (logError) {
        return NextResponse.json({ error: logError.message }, { status: 500, headers: NO_CACHE })
      }
      const page = (data ?? []) as { game_id: string; player_id: string; team: number }[]
      for (const r of page) rows.push({ game_id: r.game_id, player_id: r.player_id, player_team: r.team })
      if (page.length < PAGE) break
    }
  }

  const body: UnlocksResponse = {
    sessions,
    games,
    young: isYoungUniverse(sessions),
    steps: buildUnlockTrack(rows ? countUnlockProgress(rows) : null),
  }
  return NextResponse.json(body, { headers: NO_CACHE })
}
