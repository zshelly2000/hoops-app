// The Rundown engine: everything that turns one session's games into a
// fact-checked "slate" for the editor model. Pure data work, no AI and no
// writes, so it can run from the API route, an eval script, or a test.
//
// Callers pass the Supabase client. Every query is scoped to one universe.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { NarrativeCandidate } from '@/lib/types'

// ---------------------------------------------------------------------------
// Internal data types (mirrors DB views added in migration 004)
// ---------------------------------------------------------------------------

export interface RawSession {
  id: string
  session_date: string
  is_complete: boolean
  completed_at: string | null
}

interface RawGame {
  id: string
  session_id: string
  game_number: number
  team1_score: number
  team2_score: number
  winning_team: 1 | 2 | null
}

interface RawGamePlayer {
  id: string
  game_id: string
  player_id: string
  team: 1 | 2
  players: { id: string; name: string; nickname: string | null }
}

interface PlayerStatsFull {
  player_id: string
  name: string
  nickname: string | null
  games_played: number
  wins: number
  losses: number
  avg_plus_minus: number | null
  total_plus_minus: number
}

interface GameLogRow {
  player_id: string
  game_id: string
  session_date: string
  player_team: number
  winning_team: number | null
  plus_minus: number
  is_win: boolean
}

interface TeammateStatRow {
  player_id: string
  teammate_id: string
  games_together: number
  wins_together: number
  win_pct_together: number
}

interface OpponentStatRow {
  player_id: string
  opponent_id: string
  games_against: number
  wins_against: number
  losses_against: number
}

interface GameStrengthRow {
  game_id: string
  session_id: string
  session_date: string
  winning_team: 1 | 2 | null
  team1_rapm: number | null
  team2_rapm: number | null
  rapm_diff: number | null
  weaker_team: 1 | 2 | null
  universe_id: string
}

export type PlayerName = { name: string; nickname: string | null }

export function displayName(p: PlayerName): string {
  return p.nickname ?? p.name
}

// ---------------------------------------------------------------------------
// Helper: build a player_id → rank map from playerStats sorted by avg +/-
// ---------------------------------------------------------------------------

function buildRankMap(playerStats: PlayerStatsFull[]): Map<string, number> {
  const rankMap = new Map<string, number>()
  ;[...playerStats]
    .filter((ps) => ps.games_played > 0 && ps.avg_plus_minus !== null)
    .sort((a, b) => (b.avg_plus_minus ?? 0) - (a.avg_plus_minus ?? 0))
    .forEach((ps, i) => rankMap.set(ps.player_id, i + 1))
  return rankMap
}

// ---------------------------------------------------------------------------
// Helper: group RawGamePlayer rows by game_id
// ---------------------------------------------------------------------------

function groupByGame(gamePlayers: RawGamePlayer[]): Map<string, RawGamePlayer[]> {
  const map = new Map<string, RawGamePlayer[]>()
  for (const gp of gamePlayers) {
    const arr = map.get(gp.game_id) ?? []
    arr.push(gp)
    map.set(gp.game_id, arr)
  }
  return map
}

// ---------------------------------------------------------------------------
// Pattern detector: hot_duo
// ---------------------------------------------------------------------------

function detectHotDuo(
  sessionPlayerIds: Set<string>,
  teammateStats: TeammateStatRow[],
  playerMap: Map<string, PlayerName>,
  playerStats: PlayerStatsFull[],
  gamePlayers: RawGamePlayer[],
  games: RawGame[],
): NarrativeCandidate | null {
  const qualifying = teammateStats.filter(
    (row) =>
      sessionPlayerIds.has(row.player_id) &&
      sessionPlayerIds.has(row.teammate_id) &&
      row.games_together >= 4 &&
      row.win_pct_together >= 0.7,
  )

  if (qualifying.length === 0) return null

  qualifying.sort((a, b) => b.win_pct_together - a.win_pct_together)
  const best = qualifying[0]

  const p1 = playerMap.get(best.player_id)
  const p2 = playerMap.get(best.teammate_id)
  if (!p1 || !p2) return null

  const wins = best.wins_together
  const losses = best.games_together - wins
  const winPctStr = Math.round(best.win_pct_together * 1000)
    .toString()
    .padStart(3, '0')

  const p1Stats = playerStats.find((ps) => ps.player_id === best.player_id)
  const p2Stats = playerStats.find((ps) => ps.player_id === best.teammate_id)

  const withStats = playerStats.filter((ps) => ps.avg_plus_minus !== null && ps.games_played > 0)
  const groupAvgPM = withStats.length > 0
    ? Math.round((withStats.reduce((s, ps) => s + (ps.avg_plus_minus ?? 0), 0) / withStats.length) * 10) / 10
    : null

  // Today's games where both were on the same team
  const byGame = groupByGame(gamePlayers)
  const todayGamesTogether: { game_number: number; team1_score: number; team2_score: number; winning_team: 1 | 2 | null }[] = []
  for (const [gameId, gps] of Array.from(byGame.entries())) {
    const p1e = gps.find((gp) => gp.player_id === best.player_id)
    const p2e = gps.find((gp) => gp.player_id === best.teammate_id)
    if (p1e && p2e && p1e.team === p2e.team) {
      const g = games.find((game) => game.id === gameId)
      if (g) {
        todayGamesTogether.push({
          game_number: g.game_number,
          team1_score: g.team1_score,
          team2_score: g.team2_score,
          winning_team: g.winning_team,
        })
      }
    }
  }

  return {
    narrative_type: 'hot_duo',
    headline_hint: `${displayName(p1)} & ${displayName(p2)}: ${wins}-${losses} together, .${winPctStr} win%`,
    body_data: {
      player1_id: best.player_id,
      player2_id: best.teammate_id,
      games_together: best.games_together,
      wins_together: wins,
      losses_together: losses,
      win_pct_together: best.win_pct_together,
      player1_avg_plus_minus: p1Stats?.avg_plus_minus ?? null,
      player2_avg_plus_minus: p2Stats?.avg_plus_minus ?? null,
      group_avg_plus_minus: groupAvgPM,
      today_games_together: todayGamesTogether,
    },
    player_ids: [best.player_id, best.teammate_id],
    priority: Math.round(best.win_pct_together * 100),
    angle_options: ['dominance', 'chemistry', 'numbers', 'challenger', 'historical'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: individual_streak (win streak)
// ---------------------------------------------------------------------------

function detectIndividualStreak(
  sessionPlayerIds: Set<string>,
  gameLog: GameLogRow[],
  playerMap: Map<string, PlayerName>,
  playerStats: PlayerStatsFull[],
): NarrativeCandidate | null {
  const playerLogs = new Map<string, GameLogRow[]>()
  for (const row of gameLog) {
    if (!sessionPlayerIds.has(row.player_id)) continue
    const arr = playerLogs.get(row.player_id) ?? []
    arr.push(row)
    playerLogs.set(row.player_id, arr)
  }

  let best: { playerId: string; streak: number } | null = null

  for (const [playerId, logs] of Array.from(playerLogs.entries())) {
    let streak = 0
    for (let i = logs.length - 1; i >= 0; i--) {
      if (logs[i].is_win) streak++
      else break
    }
    if (streak >= 3 && (!best || streak > best.streak)) {
      best = { playerId, streak }
    }
  }

  if (!best) return null

  const p = playerMap.get(best.playerId)
  if (!p) return null

  const psEntry = playerStats.find((ps) => ps.player_id === best!.playerId)
  const rankMap = buildRankMap(playerStats)
  const streakLogs = (playerLogs.get(best.playerId) ?? []).slice(-best.streak)

  return {
    narrative_type: 'individual_streak',
    headline_hint: `${displayName(p)} has won ${best.streak} straight`,
    body_data: {
      player_id: best.playerId,
      streak: best.streak,
      streak_margins: streakLogs.map((row) => row.plus_minus),
      avg_plus_minus: psEntry?.avg_plus_minus ?? null,
      rank: rankMap.get(best.playerId) ?? null,
      total_wins: psEntry?.wins ?? null,
      games_played: psEntry?.games_played ?? null,
    },
    player_ids: [best.playerId],
    priority: best.streak * 10,
    angle_options: ['momentum', 'confidence', 'unstoppable', 'hot_hand', 'quietly_dominant'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: cold_streak (loss streak)
// ---------------------------------------------------------------------------

function detectColdStreak(
  sessionPlayerIds: Set<string>,
  gameLog: GameLogRow[],
  playerMap: Map<string, PlayerName>,
  playerStats: PlayerStatsFull[],
): NarrativeCandidate | null {
  const playerLogs = new Map<string, GameLogRow[]>()
  for (const row of gameLog) {
    if (!sessionPlayerIds.has(row.player_id)) continue
    const arr = playerLogs.get(row.player_id) ?? []
    arr.push(row)
    playerLogs.set(row.player_id, arr)
  }

  let best: { playerId: string; streak: number } | null = null

  for (const [playerId, logs] of Array.from(playerLogs.entries())) {
    let streak = 0
    for (let i = logs.length - 1; i >= 0; i--) {
      if (!logs[i].is_win) streak++
      else break
    }
    if (streak >= 3 && (!best || streak > best.streak)) {
      best = { playerId, streak }
    }
  }

  if (!best) return null

  const p = playerMap.get(best.playerId)
  if (!p) return null

  const psEntry = playerStats.find((ps) => ps.player_id === best!.playerId)
  const rankMap = buildRankMap(playerStats)
  const streakLogs = (playerLogs.get(best.playerId) ?? []).slice(-best.streak)

  return {
    narrative_type: 'cold_streak',
    headline_hint: `${displayName(p)} has dropped ${best.streak} in a row`,
    body_data: {
      player_id: best.playerId,
      streak: best.streak,
      streak_margins: streakLogs.map((row) => row.plus_minus),
      avg_plus_minus: psEntry?.avg_plus_minus ?? null,
      rank: rankMap.get(best.playerId) ?? null,
      games_played: psEntry?.games_played ?? null,
    },
    player_ids: [best.playerId],
    priority: 30,
    angle_options: ['bounce_back', 'due_for_a_win', 'resilience', 'searching', 'turning_point'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: rivalry
// ---------------------------------------------------------------------------

function detectRivalry(
  sessionPlayerIds: Set<string>,
  opponentStats: OpponentStatRow[],
  playerMap: Map<string, PlayerName>,
  playerStats: PlayerStatsFull[],
  gamePlayers: RawGamePlayer[],
  games: RawGame[],
): NarrativeCandidate | null {
  const qualifying = opponentStats.filter(
    (row) =>
      sessionPlayerIds.has(row.player_id) &&
      sessionPlayerIds.has(row.opponent_id) &&
      row.games_against >= 6 &&
      Math.abs(row.wins_against - row.losses_against) <= 2,
  )

  // opponent_stats is directed — every rivalry appears as two mirror rows (A→B and
  // B→A) with identical games_against, and a near-even rivalry survives the filter
  // from both directions. Collapse to one canonical row per unordered pair
  // (player_id < opponent_id) so each rivalry appears exactly once before sorting.
  const canonical = qualifying.filter((row) => row.player_id < row.opponent_id)

  if (canonical.length === 0) return null

  // Pick the most-played qualifying rivalry, not an arbitrary arrival-order row.
  canonical.sort((a, b) => b.games_against - a.games_against)
  const best = canonical[0]

  const p1 = playerMap.get(best.player_id)
  const p2 = playerMap.get(best.opponent_id)
  if (!p1 || !p2) return null

  const rankMap = buildRankMap(playerStats)
  const p1Stats = playerStats.find((ps) => ps.player_id === best.player_id)
  const p2Stats = playerStats.find((ps) => ps.player_id === best.opponent_id)

  // Find today's matchup (p1 and p2 on opposite teams)
  // Resolve tonight's head-to-head game to an explicit WINNER-ATTRIBUTED result.
  // (A bare team1-team2 score forces the editor to infer who won, which inverted
  // a real edition — team1 isn't always the canonical player's side.)
  const byGame = groupByGame(gamePlayers)
  let todayMatchup:
    | { winner: string; loser: string; winner_score: number; loser_score: number }
    | { tie: true; players: [string, string]; score: string }
    | null = null
  // Count EVERY tonight game where the two were on opposite teams (not just the first).
  // Without this the editor invented the count ("one of two meetings" when they met 4
  // times); todayMatchup stays the first such game as the representative result.
  let todayMeetingCount = 0
  for (const [gameId, gps] of Array.from(byGame.entries())) {
    const p1e = gps.find((gp) => gp.player_id === best.player_id)
    const p2e = gps.find((gp) => gp.player_id === best.opponent_id)
    if (p1e && p2e && p1e.team !== p2e.team) {
      const g = games.find((game) => game.id === gameId)
      if (g) {
        todayMeetingCount++
        if (!todayMatchup) {
          const p1Score = p1e.team === 1 ? g.team1_score : g.team2_score
          const p2Score = p2e.team === 1 ? g.team1_score : g.team2_score
          if (g.winning_team === null) {
            todayMatchup = {
              tie: true,
              players: [displayName(p1), displayName(p2)],
              score: `${p1Score}-${p2Score}`,
            }
          } else {
            const p1Won = g.winning_team === p1e.team
            todayMatchup = {
              winner: displayName(p1Won ? p1 : p2),
              loser: displayName(p1Won ? p2 : p1),
              winner_score: p1Won ? p1Score : p2Score,
              loser_score: p1Won ? p2Score : p1Score,
            }
          }
        }
      }
    }
  }

  return {
    narrative_type: 'rivalry',
    headline_hint: `${displayName(p1)} vs ${displayName(p2)}: ${best.wins_against}-${best.losses_against} all-time, met again today`,
    body_data: {
      player1_id: best.player_id,
      player2_id: best.opponent_id,
      player1_wins: best.wins_against,
      player2_wins: best.losses_against,
      games_played: best.games_against,
      player1_rank: rankMap.get(best.player_id) ?? null,
      player2_rank: rankMap.get(best.opponent_id) ?? null,
      player1_avg_plus_minus: p1Stats?.avg_plus_minus ?? null,
      player2_avg_plus_minus: p2Stats?.avg_plus_minus ?? null,
      today_matchup: todayMatchup,
      today_meeting_count: todayMeetingCount,
    },
    player_ids: [best.player_id, best.opponent_id],
    priority: 40,
    angle_options: [
      'even_series',
      'next_chapter',
      'personal',
      'cant_separate_them',
      'score_to_settle',
    ],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: upset
// ---------------------------------------------------------------------------

// The platform-wide upset definition, mirroring the player_upset_wins view:
// the weaker team on paper wins AND the RAPM gap is at least this threshold.
const UPSET_RAPM_DIFF_MIN = 0.1

function detectUpset(
  gameStrength: GameStrengthRow[],
  games: RawGame[],
  gamePlayers: RawGamePlayer[],
): NarrativeCandidate | null {
  const upsets = gameStrength.filter(
    (gs) =>
      gs.rapm_diff !== null &&
      gs.rapm_diff >= UPSET_RAPM_DIFF_MIN &&
      gs.winning_team !== null &&
      gs.winning_team === gs.weaker_team,
  )
  if (upsets.length === 0) return null

  upsets.sort((a, b) => (b.rapm_diff ?? 0) - (a.rapm_diff ?? 0))
  const best = upsets[0]

  const game = games.find((g) => g.id === best.game_id)
  if (!game || best.winning_team === null || best.rapm_diff === null) return null

  const gamePlayersInGame = gamePlayers.filter((gp) => gp.game_id === game.id)
  const team1Players = gamePlayersInGame.filter((gp) => gp.team === 1).map((gp) => displayName(gp.players))
  const team2Players = gamePlayersInGame.filter((gp) => gp.team === 2).map((gp) => displayName(gp.players))

  // Winner attribution comes from the view's winning_team (which, for an upset,
  // IS the weaker team) — pre-computed here so the editor copies, never derives.
  const winnerPlayers = best.winning_team === 1 ? team1Players : team2Players
  const loserPlayers = best.winning_team === 1 ? team2Players : team1Players
  const winnerScore = best.winning_team === 1 ? game.team1_score : game.team2_score
  const loserScore = best.winning_team === 1 ? game.team2_score : game.team1_score

  return {
    narrative_type: 'upset',
    headline_hint: `Upset: weaker team on paper won ${winnerScore}-${loserScore}, RAPM gap ${best.rapm_diff.toFixed(2)}`,
    body_data: {
      game_id: best.game_id,
      game_number: game.game_number,
      total_games_in_session: games.length,
      team1_score: game.team1_score,
      team2_score: game.team2_score,
      team1_players: team1Players,
      team2_players: team2Players,
      winning_team: best.winning_team,
      weaker_team: best.weaker_team,
      rapm_diff: best.rapm_diff,
      winner_players: winnerPlayers,
      loser_players: loserPlayers,
      winner_score: winnerScore,
      loser_score: loserScore,
    },
    player_ids: [],
    priority: Math.round(best.rapm_diff * 100),
    angle_options: ['nobody_saw_it', 'David_and_Goliath', 'numbers_dont_lie', 'chaos', 'belief'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: climber
// ---------------------------------------------------------------------------

function detectClimber(
  sessionPlayerIds: Set<string>,
  playerStats: PlayerStatsFull[],
  gameLog: GameLogRow[],
  sessionGameIds: Set<string>,
  playerMap: Map<string, PlayerName>,
): NarrativeCandidate | null {
  // Current rankings — 5+ games filter matches the leaderboard default
  const withStats = playerStats.filter(
    (ps) => ps.games_played >= 5 && ps.avg_plus_minus !== null,
  )
  const currentSorted = [...withStats].sort(
    (a, b) => (b.avg_plus_minus ?? 0) - (a.avg_plus_minus ?? 0),
  )
  const currentRankMap = new Map<string, number>()
  currentSorted.forEach((ps, idx) => currentRankMap.set(ps.player_id, idx + 1))

  // Today's games contribution per player (used only for detection)
  const todayLog = gameLog.filter((row) => sessionGameIds.has(row.game_id))
  const todayByPlayer = new Map<string, { total_pm: number; game_count: number }>()
  for (const row of todayLog) {
    const existing = todayByPlayer.get(row.player_id) ?? { total_pm: 0, game_count: 0 }
    todayByPlayer.set(row.player_id, {
      total_pm: existing.total_pm + row.plus_minus,
      game_count: existing.game_count + 1,
    })
  }

  // Pre-session averages — used only to detect who improved significantly today
  const preStats = playerStats
    .map((ps) => {
      const today = todayByPlayer.get(ps.player_id)
      if (!today) {
        return { player_id: ps.player_id, pre_avg: ps.avg_plus_minus, pre_games: ps.games_played }
      }
      const preTotalPm = ps.total_plus_minus - today.total_pm
      const preGames = ps.games_played - today.game_count
      return {
        player_id: ps.player_id,
        pre_avg: preGames > 0 ? preTotalPm / preGames : null,
        pre_games: preGames,
      }
    })
    .filter((ps) => ps.pre_games > 0 && ps.pre_avg !== null)

  preStats.sort((a, b) => (b.pre_avg ?? 0) - (a.pre_avg ?? 0))
  const preRankMap = new Map<string, number>()
  preStats.forEach((ps, idx) => preRankMap.set(ps.player_id, idx + 1))

  let best: { playerId: string; gained: number } | null = null
  for (const playerId of Array.from(sessionPlayerIds)) {
    const currentRank = currentRankMap.get(playerId)
    const preRank = preRankMap.get(playerId)
    if (!currentRank || !preRank) continue
    const gained = preRank - currentRank
    // Must have a positive avg +/- — a climber from -4 to -2 is not a compelling story
    const psCheck = playerStats.find((ps) => ps.player_id === playerId)
    if (gained >= 3 && (psCheck?.avg_plus_minus ?? 0) > 0 && (!best || gained > best.gained)) {
      best = { playerId, gained }
    }
  }

  if (!best) return null

  const p = playerMap.get(best.playerId)
  if (!p) return null

  const bestCurrentRank = currentRankMap.get(best.playerId) ?? 0
  const psEntry = playerStats.find((ps) => ps.player_id === best!.playerId)

  // 3 players ranked immediately below in the 5+ games leaderboard
  const playersNearRank = currentSorted
    .slice(bestCurrentRank, bestCurrentRank + 3)
    .map((ps) => {
      const pName = playerMap.get(ps.player_id)
      return pName ? displayName(pName) : ps.player_id
    })

  // Session-specific performance: what they did today to earn this story
  const todayEntry = todayByPlayer.get(best.playerId)
  const sessionGames = todayEntry?.game_count ?? 0
  const sessionTotalPM = todayEntry?.total_pm ?? 0
  const sessionWins = todayLog.filter(
    (row) => row.player_id === best!.playerId && row.is_win,
  ).length
  const sessionLosses = sessionGames - sessionWins
  const sessionAvgPM = sessionGames > 0
    ? Math.round((sessionTotalPM / sessionGames) * 10) / 10
    : null

  return {
    narrative_type: 'climber',
    headline_hint: `${displayName(p)} is ranked #${bestCurrentRank} among players with 5+ games`,
    body_data: {
      player_id: best.playerId,
      current_rank: bestCurrentRank,
      avg_plus_minus: psEntry?.avg_plus_minus ?? null,
      win_pct: psEntry && psEntry.games_played > 0
        ? Math.round((psEntry.wins / psEntry.games_played) * 100) / 100
        : null,
      games_played: psEntry?.games_played ?? null,
      session_wins: sessionWins,
      session_losses: sessionLosses,
      session_avg_plus_minus: sessionAvgPM,
      players_near_rank: playersNearRank,
      rank_definition: 'Ranked among players with 5 or more games played, by avg plus-minus.',
    },
    player_ids: [best.playerId],
    priority: 50,
    angle_options: ['rising', 'statement_game', 'moving_up', 'watch_out', 'arrival'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: milestones (live crossings, session-date anchor, NO snapshot)
//
// Replaces the retired veteran_milestone detector, which fired on
// games_played === m — a CURRENT-TOTAL check that misfires when regenerating an
// older edition (it reads today's total, not the total as of that night). Every
// milestone here is a GENUINE tonight-crossing computed from the player's full game
// history: before = games STRICTLY before tonight (session_date < tonight), after =
// before + tonight's games (session_id === tonight). A milestone fires only when
// before < threshold && after >= threshold, so a player long past a threshold never
// re-fires it. One candidate per player; co-occurring milestones (e.g. 200th game
// AND 100th win) fold into that single candidate. Milestones key on player_id, never
// name (guards the duplicate-name records).
// ---------------------------------------------------------------------------

// Minimal per-game history row for milestone math (one row per player per game,
// the player's full career up to and including tonight, globally ordered).
export interface MilestoneHistoryRow {
  player_id: string
  session_id: string
  session_date: string
  game_number: number
  is_win: boolean
  winning_team: number | null
}

const GAME_COUNT_TIERS = [150, 200, 250, 300, 500, 1000]
const WIN_COUNT_TIERS = [50, 100, 250, 500]
const ATTENDANCE_TIERS = [100, 200]
const PB_STREAK_MIN = 5            // a new personal-best win streak only fires at >= 5
const ANNIVERSARY_WINDOW_DAYS = 90 // first session within 90d on/after the N-year mark

type MilestoneTier = 'marquee' | 'notable' | 'minor'

export interface MilestoneHit {
  kind: 'game_count' | 'win_count' | 'attendance' | 'personal_best_streak' | 'anniversary'
  tier: MilestoneTier
  label: string                    // editor-facing, e.g. "500th career game"
  before?: number                  // count coming into tonight
  after?: number                   // count after tonight
  threshold?: number
  detail?: string                  // extra context, e.g. "first played 2021-06-10"
}

function tierRank(t: MilestoneTier): number {
  return t === 'marquee' ? 3 : t === 'notable' ? 2 : 1
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd']
  const v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}

// YYYY-MM-DD + n years, preserving month/day (UTC so no TZ drift). Feb-29 firsts roll
// to Mar-01 in non-leap years, which is fine for an anniversary window.
function addYears(isoDate: string, n: number): string {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(y + n, m - 1, d)).toISOString().slice(0, 10)
}

function daysBetween(aIso: string, bIso: string): number {
  return Math.round(
    (new Date(aIso + 'T12:00:00Z').getTime() - new Date(bIso + 'T12:00:00Z').getTime()) / 86400000,
  )
}

function detectMilestones(
  sessionPlayerIds: Set<string>,
  history: MilestoneHistoryRow[], // ALL rows for session players, session_date <= tonight
  session: RawSession,
  playerStats: PlayerStatsFull[],
  playerMap: Map<string, PlayerName>,
  sessionOrderKey: Map<string, string>, // session_id → chronological sort key
): NarrativeCandidate[] {
  const tonightSession = session.id
  const tonightDate = session.session_date
  // Tonight's place in the session chronology. "before" = sessions strictly earlier
  // than this key (which correctly INCLUDES an earlier session on the same day);
  // tonight's own rows share this key and are excluded from before by the strict <.
  const tonightKey = sessionOrderKey.get(tonightSession) ?? `${session.session_date}#~`
  const keyOf = (r: MilestoneHistoryRow): string => sessionOrderKey.get(r.session_id) ?? r.session_date

  // Group history by player, then sort each player's rows by TRUE session chronology
  // (order key, then game_number) — game_number alone interleaves two same-day sessions.
  const byPlayer = new Map<string, MilestoneHistoryRow[]>()
  for (const r of history) {
    if (!sessionPlayerIds.has(r.player_id)) continue
    const arr = byPlayer.get(r.player_id) ?? []
    arr.push(r)
    byPlayer.set(r.player_id, arr)
  }
  for (const arr of Array.from(byPlayer.values())) {
    arr.sort((a, b) => {
      const ka = keyOf(a), kb = keyOf(b)
      return ka === kb ? a.game_number - b.game_number : ka < kb ? -1 : 1
    })
  }

  const statsById = new Map(playerStats.map((ps) => [ps.player_id, ps]))
  const out: NarrativeCandidate[] = []

  for (const [playerId, rows] of Array.from(byPlayer.entries())) {
    const before = rows.filter((r) => keyOf(r) < tonightKey)
    const tonight = rows.filter((r) => r.session_id === tonightSession)
    if (tonight.length === 0) continue // no games tonight (shouldn't happen for a session player)

    const hits: MilestoneHit[] = []

    // --- game-count ---
    const beforeGames = before.length
    const afterGames = beforeGames + tonight.length
    for (const T of GAME_COUNT_TIERS) {
      if (beforeGames < T && afterGames >= T) {
        hits.push({
          kind: 'game_count', threshold: T, before: beforeGames, after: afterGames,
          tier: T === 1000 ? 'marquee' : T === 500 ? 'notable' : 'minor',
          label: `${ordinal(T)} career game`,
        })
      }
    }

    // --- win-count (ties are not wins) ---
    const beforeWins = before.filter((r) => r.is_win === true).length
    const afterWins = beforeWins + tonight.filter((r) => r.is_win === true).length
    for (const T of WIN_COUNT_TIERS) {
      if (beforeWins < T && afterWins >= T) {
        hits.push({
          kind: 'win_count', threshold: T, before: beforeWins, after: afterWins,
          tier: T >= 250 ? 'notable' : 'minor',
          label: `${ordinal(T)} career win`,
        })
      }
    }

    // --- attendance (distinct sessions, not games) ---
    const beforeSessions = new Set(before.map((r) => r.session_id)).size
    const afterSessions = beforeSessions + 1 // tonight is one new, strictly-later session
    for (const T of ATTENDANCE_TIERS) {
      if (beforeSessions < T && afterSessions >= T) {
        hits.push({
          kind: 'attendance', threshold: T, before: beforeSessions, after: afterSessions,
          tier: 'notable',
          label: `${ordinal(T)} session with the group`,
        })
      }
    }

    // --- personal-best win streak (ties NEUTRAL, gate >= PB_STREAK_MIN) ---
    // Streaks span sessions. Tie (winning_team null) neither extends nor breaks the run.
    const streakStep = (running: number, r: MilestoneHistoryRow): number => {
      if (r.winning_team === null) return running          // tie → neutral
      return r.is_win === true ? running + 1 : 0            // win → +1, loss → reset
    }
    let priorMax = 0, runBefore = 0
    for (const r of before) { runBefore = streakStep(runBefore, r); if (runBefore > priorMax) priorMax = runBefore }
    let running = runBefore, newMax = priorMax, beatenTonight = false
    for (const r of tonight) {
      running = streakStep(running, r)
      if (running > newMax) newMax = running
      if (running > priorMax) beatenTonight = true
    }
    if (beatenTonight && newMax >= PB_STREAK_MIN) {
      hits.push({
        kind: 'personal_best_streak', before: priorMax, after: newMax,
        tier: 'minor',
        label: `personal-best ${newMax}-game win streak`,
        detail: priorMax > 0 ? `previous best ${priorMax}` : undefined,
      })
    }

    // --- anniversary (windowed; highest qualifying N only) ---
    // first game ever = earliest row (history reaches back to the first game). Fire the
    // first session at/after the N-year mark, within 90 days, where the player's prior
    // session was still before the mark (genuine crossing). Highest N only → no stacking.
    const firstDate = rows[0].session_date
    const prevSessionDate = before.length > 0 ? before[before.length - 1].session_date : null
    if (prevSessionDate) {
      for (let N = 7; N >= 1; N--) {
        const anniv = addYears(firstDate, N)
        if (tonightDate >= anniv && prevSessionDate < anniv && daysBetween(tonightDate, anniv) <= ANNIVERSARY_WINDOW_DAYS) {
          hits.push({
            kind: 'anniversary', threshold: N,
            tier: N >= 5 ? 'notable' : 'minor',
            label: `${N}-year anniversary with the group`,
            detail: `first played ${firstDate}`,
          })
          break
        }
      }
    }

    if (hits.length === 0) continue

    // One candidate per player; fold all hits, marquee-first; tier = highest hit.
    hits.sort((a, b) => tierRank(b.tier) - tierRank(a.tier))
    const topTier = hits[0].tier
    const p = playerMap.get(playerId)
    if (!p) continue
    const ps = statsById.get(playerId)
    const priority = topTier === 'marquee' ? 95 : topTier === 'notable' ? 65 : 40

    out.push({
      narrative_type: 'milestone',
      headline_hint: `${displayName(p)} reached ${hits.map((h) => h.label).join(' and ')}`,
      body_data: {
        player_id: playerId,
        tier: topTier,
        milestones: hits,
        career_wins: ps?.wins ?? null,
        career_losses: ps?.losses ?? null,
        win_pct: ps && ps.games_played > 0 ? Math.round((ps.wins / ps.games_played) * 100) / 100 : null,
        avg_plus_minus: ps?.avg_plus_minus ?? null,
      },
      player_ids: [playerId],
      priority,
      angle_options: ['milestone', 'longevity', 'dedication', 'veteran', 'journey'],
    })
  }

  return out
}

// ---------------------------------------------------------------------------
// Pattern detector: session_recap (always generates)
// ---------------------------------------------------------------------------

function detectSessionRecap(
  games: RawGame[],
  gamePlayers: RawGamePlayer[],
  gameLog: GameLogRow[],
  sessionGameIds: Set<string>,
  playerStats: PlayerStatsFull[],
  playerMap: Map<string, PlayerName>,
): NarrativeCandidate {
  const totalGames = games.length
  const uniquePlayers = new Set(gamePlayers.map((gp) => gp.player_id)).size

  let highestCombined = -Infinity
  let lowestCombined = Infinity
  let highestMargin = -Infinity
  let lowestMargin = Infinity
  let totalPoints = 0
  let highestScoreGame = games[0]
  let lowestScoreGame = games[0]
  let biggestBlowout = games[0]
  let closestGame = games[0]

  for (const game of games) {
    const combined = game.team1_score + game.team2_score
    const margin = Math.abs(game.team1_score - game.team2_score)
    totalPoints += combined
    if (combined > highestCombined) { highestCombined = combined; highestScoreGame = game }
    if (combined < lowestCombined) { lowestCombined = combined; lowestScoreGame = game }
    if (margin > highestMargin) { highestMargin = margin; biggestBlowout = game }
    if (margin < lowestMargin) { lowestMargin = margin; closestGame = game }
  }

  // Top performer and session leaders
  const todayLog = gameLog.filter((row) => sessionGameIds.has(row.game_id))
  const playerSessionStats = new Map<string, { total_pm: number; wins: number; total: number }>()
  for (const row of todayLog) {
    const existing = playerSessionStats.get(row.player_id) ?? { total_pm: 0, wins: 0, total: 0 }
    playerSessionStats.set(row.player_id, {
      total_pm: existing.total_pm + row.plus_minus,
      wins: existing.wins + (row.is_win ? 1 : 0),
      total: existing.total + 1,
    })
  }

  let topPerformerName: string | null = null
  let topPerformerAvgPM: number | null = null
  let mostWinsName: string | null = null
  let mostWinsCount = 0
  let undefeatedPlayer: string | null = null

  for (const [pid, stats] of Array.from(playerSessionStats.entries())) {
    const avgPM = stats.total > 0
      ? Math.round((stats.total_pm / stats.total) * 10) / 10
      : null
    if (avgPM !== null && (topPerformerAvgPM === null || avgPM > topPerformerAvgPM)) {
      topPerformerAvgPM = avgPM
      const pn = playerMap.get(pid)
      topPerformerName = pn ? displayName(pn) : null
    }
    if (stats.wins > mostWinsCount) {
      mostWinsCount = stats.wins
      const pn = playerMap.get(pid)
      mostWinsName = pn ? displayName(pn) : null
    }
    if (stats.wins === stats.total && stats.total >= 3) {
      const pn = playerMap.get(pid)
      undefeatedPlayer = pn ? displayName(pn) : null
    }
  }

  // Suppress unused warning — playerStats available for future enrichment
  void playerStats

  return {
    narrative_type: 'session_recap',
    headline_hint: `${totalGames} games, ${uniquePlayers} players, ${totalPoints} total points`,
    body_data: {
      total_games: totalGames,
      total_players: uniquePlayers,
      total_points: totalPoints,
      highest_score: highestScoreGame
        ? `${highestScoreGame.team1_score}-${highestScoreGame.team2_score}`
        : 'N/A',
      lowest_score: lowestScoreGame
        ? `${lowestScoreGame.team1_score}-${lowestScoreGame.team2_score}`
        : 'N/A',
      closest_game: closestGame
        ? `${closestGame.team1_score}-${closestGame.team2_score} (margin: ${lowestMargin})`
        : 'N/A',
      biggest_blowout: biggestBlowout
        ? `${biggestBlowout.team1_score}-${biggestBlowout.team2_score} (margin: ${highestMargin})`
        : 'N/A',
      top_performer: topPerformerName,
      top_performer_avg_pm: topPerformerAvgPM,
      most_wins_player: mostWinsName,
      most_wins_count: mostWinsCount,
      undefeated_player: undefeatedPlayer,
    },
    player_ids: [],
    priority: 20,
    angle_options: ['by_the_numbers', 'what_happened', 'the_session', 'recap', 'from_the_run'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: defensive_battle
// ---------------------------------------------------------------------------

function detectDefensiveBattle(
  games: RawGame[],
  gamePlayers: RawGamePlayer[],
): NarrativeCandidate | null {
  let lowestCombined = Infinity
  let targetGame: RawGame | null = null

  for (const game of games) {
    const combined = game.team1_score + game.team2_score
    if (combined < lowestCombined) {
      lowestCombined = combined
      targetGame = game
    }
  }

  if (!targetGame || lowestCombined > 14) return null

  const gamePlayersInGame = gamePlayers.filter((gp) => gp.game_id === targetGame!.id)
  const team1Players = gamePlayersInGame.filter((gp) => gp.team === 1).map((gp) => displayName(gp.players))
  const team2Players = gamePlayersInGame.filter((gp) => gp.team === 2).map((gp) => displayName(gp.players))

  return {
    narrative_type: 'defensive_battle',
    headline_hint: `Lowest scoring game: ${targetGame.team1_score}-${targetGame.team2_score}, combined ${lowestCombined}`,
    body_data: {
      game_id: targetGame.id,
      game_number: targetGame.game_number,
      total_games_in_session: games.length,
      team1_score: targetGame.team1_score,
      team2_score: targetGame.team2_score,
      combined: lowestCombined,
      team1_players: team1Players,
      team2_players: team2Players,
    },
    player_ids: [],
    priority: 25,
    angle_options: [
      'grind',
      'defense_wins',
      'low_scoring',
      'ugly_beautiful',
      'stop_everything',
    ],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: shootout
// ---------------------------------------------------------------------------

function detectShootout(
  games: RawGame[],
  gamePlayers: RawGamePlayer[],
): NarrativeCandidate | null {
  let highestCombined = -Infinity
  let targetGame: RawGame | null = null

  for (const game of games) {
    const combined = game.team1_score + game.team2_score
    if (combined > highestCombined) {
      highestCombined = combined
      targetGame = game
    }
  }

  if (!targetGame || highestCombined < 28) return null

  const gamePlayersInGame = gamePlayers.filter((gp) => gp.game_id === targetGame!.id)
  const team1Players = gamePlayersInGame.filter((gp) => gp.team === 1).map((gp) => displayName(gp.players))
  const team2Players = gamePlayersInGame.filter((gp) => gp.team === 2).map((gp) => displayName(gp.players))

  return {
    narrative_type: 'shootout',
    headline_hint: `Highest scoring game: ${targetGame.team1_score}-${targetGame.team2_score}, combined ${highestCombined}`,
    body_data: {
      game_id: targetGame.id,
      game_number: targetGame.game_number,
      total_games_in_session: games.length,
      team1_score: targetGame.team1_score,
      team2_score: targetGame.team2_score,
      combined: highestCombined,
      team1_players: team1Players,
      team2_players: team2Players,
    },
    player_ids: [],
    priority: 25,
    angle_options: [
      'fireworks',
      'nobody_playing_d',
      'offense_on_display',
      'track_meet',
      'historic_scoring',
    ],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: perfect_session
// ---------------------------------------------------------------------------

function detectPerfectSession(
  gameLog: GameLogRow[],
  sessionGameIds: Set<string>,
  playerMap: Map<string, PlayerName>,
  playerStats: PlayerStatsFull[],
): NarrativeCandidate | null {
  const todayLog = gameLog.filter((row) => sessionGameIds.has(row.game_id))

  const playerTodayGames = new Map<string, { wins: number; total: number }>()
  for (const row of todayLog) {
    const existing = playerTodayGames.get(row.player_id) ?? { wins: 0, total: 0 }
    playerTodayGames.set(row.player_id, {
      wins: existing.wins + (row.is_win ? 1 : 0),
      total: existing.total + 1,
    })
  }

  let best: { playerId: string; games: number } | null = null
  for (const [playerId, stats] of Array.from(playerTodayGames.entries())) {
    if (stats.wins === stats.total && stats.total >= 3) {
      if (!best || stats.total > best.games) {
        best = { playerId, games: stats.total }
      }
    }
  }

  if (!best) return null

  const p = playerMap.get(best.playerId)
  if (!p) return null

  const psEntry = playerStats.find((ps) => ps.player_id === best!.playerId)
  const rankMap = buildRankMap(playerStats)
  const wonGameMargins = todayLog
    .filter((row) => row.player_id === best!.playerId && row.is_win)
    .map((row) => row.plus_minus)

  return {
    narrative_type: 'perfect_session',
    headline_hint: `${displayName(p)} went ${best.games}-0 today`,
    body_data: {
      player_id: best.playerId,
      games: best.games,
      wins: best.games,
      won_game_margins: wonGameMargins,
      avg_plus_minus: psEntry?.avg_plus_minus ?? null,
      rank: rankMap.get(best.playerId) ?? null,
    },
    player_ids: [best.playerId],
    priority: 55,
    angle_options: ['untouchable', 'perfect', 'dominant', 'undefeated', 'immovable'],
  }
}

// ---------------------------------------------------------------------------
// Pattern detector: returner
// ---------------------------------------------------------------------------

function detectReturner(
  sessionPlayerIds: Set<string>,
  gameLog: GameLogRow[],
  sessionGameIds: Set<string>,
  playerStats: PlayerStatsFull[],
  playerMap: Map<string, PlayerName>,
  sessionDate: string,
): NarrativeCandidate | null {
  // Count how many games each player played today
  const todayGameCount = new Map<string, number>()
  for (const row of gameLog) {
    if (!sessionGameIds.has(row.game_id)) continue
    todayGameCount.set(row.player_id, (todayGameCount.get(row.player_id) ?? 0) + 1)
  }

  // Players who have non-today entries in the 30-day log (played recently)
  const playedRecentlyIds = new Set<string>()
  for (const row of gameLog) {
    if (!sessionGameIds.has(row.game_id)) {
      playedRecentlyIds.add(row.player_id)
    }
  }

  const statsMap = new Map(playerStats.map((ps) => [ps.player_id, ps]))

  let firstReturner: string | null = null
  for (const playerId of Array.from(sessionPlayerIds)) {
    if (playedRecentlyIds.has(playerId)) continue
    const ps = statsMap.get(playerId)
    const todayCount = todayGameCount.get(playerId) ?? 0
    if (!ps || ps.games_played <= todayCount) continue
    firstReturner = playerId
    break
  }

  if (!firstReturner) return null

  const p = playerMap.get(firstReturner)
  if (!p) return null

  // How many days away — last non-today game entry from gameLog (sorted ascending)
  const nonTodayLogs = gameLog.filter(
    (row) => !sessionGameIds.has(row.game_id) && row.player_id === firstReturner,
  )
  const lastGameDate = nonTodayLogs.length > 0
    ? nonTodayLogs[nonTodayLogs.length - 1].session_date
    : null
  let daysAway = 30 // minimum by definition (not in the lookback window)
  if (lastGameDate) {
    const last = new Date(lastGameDate + 'T12:00:00')
    // Anchor to the SESSION's date, not Date.now(), so the gap is measured as of
    // the run being written about (correct in production — session is current —
    // and correct when regenerating an older edition).
    const asOf = new Date(sessionDate + 'T12:00:00')
    daysAway = Math.round((asOf.getTime() - last.getTime()) / (1000 * 60 * 60 * 24))
  }

  // W-L before leaving = total minus today's contribution
  const psEntry = statsMap.get(firstReturner)
  const todayCount = todayGameCount.get(firstReturner) ?? 0
  const todayLogs = gameLog.filter(
    (row) => sessionGameIds.has(row.game_id) && row.player_id === firstReturner,
  )
  const todayWins = todayLogs.filter((row) => row.is_win).length
  const preWins = psEntry != null ? psEntry.wins - todayWins : null
  const preLosses = psEntry != null
    ? (psEntry.games_played - todayCount) - (psEntry.wins - todayWins)
    : null
  const returnLosses = todayCount - todayWins

  return {
    narrative_type: 'returner',
    headline_hint: `${displayName(p)} returned after 30+ days away`,
    body_data: {
      player_id: firstReturner,
      days_away: daysAway,
      pre_wins: preWins,
      pre_losses: preLosses,
      return_result: `${todayWins}W-${returnLosses}L`,
      return_margins: todayLogs.map((row) => row.plus_minus),
    },
    player_ids: [firstReturner],
    priority: 35,
    angle_options: [
      'theyre_back',
      'return',
      'welcome_back',
      'absence_makes',
      'back_in_the_gym',
    ],
  }
}

// ---------------------------------------------------------------------------
// Slate builder — turn the raw candidate list into editor-facing facts.
//
// Governing principle: the editor receives ONLY facts clearly tagged as either
// "tonight" (happened this run) or "standing" (all-time / context), and must
// never blur the two. Names are always resolved (never raw UUIDs), and the only
// rank presented is the 5+-games leaderboard rank (it must match the portal).
// ---------------------------------------------------------------------------

export interface SlateEntry {
  type: string
  players: string[]
  tonight: Record<string, unknown>
  standing: Record<string, unknown>
}

export interface EditionStory {
  type: string
  headline: string
  body: string
}

// Editorial guidance (NOT printable facts): how substantive the night genuinely
// was, so the editor can size the edition honestly instead of treating 3 stories as
// a floor and padding with standing context. game count + a count of ELEVATING
// tonight events (milestone / perfect sweep / upset) — routine rivalries, returns,
// recaps, and ranks are night content, not elevating events.
export interface Substance {
  games_tonight: number
  notable_tonight_event_count: number
  notable_tonight_events: string[]
  // Present only when a marquee milestone (e.g. a 1000th career game) was crossed
  // tonight — an explicit, NON-printable signal that this is lead-worthy news.
  marquee_milestone?: string
}

function pct(p: number): string {
  return '.' + Math.round(p * 1000).toString().padStart(3, '0')
}

// Whole-percent string so the editor never has to multiply a 0.xx win rate by 100.
function pctWhole(p: number | null | undefined): string | null {
  return p === null || p === undefined ? null : `${Math.round(p * 100)}%`
}

// Strip absent fields so the editor only ever sees PRESENT, true facts. A field
// that isn't in the slate cannot be narrated as an absence ("nobody went
// undefeated" was undefeated_player:null read as a positive claim). Removes
// null/undefined, empty strings, the 'N/A' sentinel, and empty arrays — but KEEPS
// 0 and false, which are real facts (a +/- of 0; teamed_up_tonight:false, the
// banned-inference guard that must survive).
function prune(facts: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(facts)) {
    if (v === null || v === undefined || v === '' || v === 'N/A') continue
    if (Array.isArray(v) && v.length === 0) continue
    out[k] = v
  }
  return out
}

// Substance-scaled ceiling on how many candidate stories the editor may RECEIVE.
// A prompt ceiling alone proved unreliable across four rounds — the model tells every
// true story it is handed — so we enforce length structurally, the same way prune
// enforces grounding: the editor physically cannot write a story for a candidate it
// was never given. Base scales with games played; each genuine tonight event
// (milestone / perfect sweep / upset) lifts the cap by one, so a low-game but eventful
// night still reads full.
function candidateCap(gamesTonight: number, notableEventCount: number): number {
  const base = gamesTonight <= 3 ? 2 : gamesTonight <= 6 ? 3 : 4
  return base + notableEventCount
}

function buildSlate(
  candidates: NarrativeCandidate[],
  playerMap: Map<string, PlayerName>,
): SlateEntry[] {
  const name = (id: string) => {
    const p = playerMap.get(id)
    return p ? displayName(p) : id
  }

  const entries: SlateEntry[] = []
  for (const c of candidates) {
    const b = c.body_data as Record<string, unknown>
    const players = c.player_ids.map(name)
    let tonight: Record<string, unknown> = {}
    let standing: Record<string, unknown> = {}

    switch (c.narrative_type) {
      case 'hot_duo': {
        const today = (b.today_games_together as unknown[]) ?? []
        standing = {
          record_together: `${b.wins_together}-${b.losses_together} as teammates across ${b.games_together} games (${pct(b.win_pct_together as number)} win rate)`,
        }
        // FIX 1: explicit "did NOT play together tonight" flag — banned-inference guard.
        tonight = { teamed_up_tonight: today.length > 0 }
        break
      }
      case 'rivalry': {
        // FIX 4: drop the all-players rank fields entirely; the rivalry carries no
        // canonical rank (the climber's 5+-games rank is the only one we present).
        // Pre-compute the series leader + margin so the editor copies the spread
        // rather than subtracting two records itself (it once said "by one" for 81-79).
        const w1 = b.player1_wins as number
        const w2 = b.player2_wins as number
        const margin = Math.abs(w1 - w2)
        const series_summary =
          w1 === w2
            ? `The series is tied ${w1}-${w2} across ${b.games_played} games`
            : `${w1 > w2 ? players[0] : players[1]} leads the series ${Math.max(w1, w2)}-${Math.min(w1, w2)}, by ${margin} game${margin === 1 ? '' : 's'}, across ${b.games_played} games`
        standing = {
          series_summary,
          series_leader: w1 === w2 ? null : w1 > w2 ? players[0] : players[1],
          series_lead_margin: margin,
        }
        // WINNER-ATTRIBUTED tonight result — a pre-formatted string the editor copies,
        // never a bare score it must assign a direction to.
        const m = b.today_matchup as
          | { winner: string; loser: string; winner_score: number; loser_score: number }
          | { tie: true; players: [string, string]; score: string }
          | null
        // meetings_tonight is the GROUND-TRUTH count of times they were on opposite
        // teams tonight; `result` is just ONE of those meetings (the representative).
        const meetings = b.today_meeting_count as number
        if (m && 'tie' in m) {
          tonight = { met_tonight: true, meetings_tonight: meetings, result: `${m.players[0]} and ${m.players[1]} tied ${m.score}` }
        } else if (m) {
          tonight = { met_tonight: true, meetings_tonight: meetings, result: `${m.winner} beat ${m.loser} ${m.winner_score}-${m.loser_score}` }
        } else {
          tonight = { met_tonight: false }
        }
        break
      }
      case 'climber': {
        // Canonical 5+-games leaderboard rank (matches the portal).
        standing = {
          rank: `#${b.current_rank} among players with 5+ games, by average plus-minus`,
          avg_plus_minus: b.avg_plus_minus,
          win_pct: pctWhole(b.win_pct as number | null),
          games_played: b.games_played,
          players_just_below: b.players_near_rank,
        }
        tonight = { record: `${b.session_wins}-${b.session_losses}` }
        break
      }
      case 'returner': {
        standing = {
          days_away: b.days_away,
          record_before_return: `${b.pre_wins}-${b.pre_losses}`,
        }
        // FIX 2: the REAL return_result from the detector (never a mock value).
        tonight = { result: b.return_result, margins: b.return_margins }
        break
      }
      case 'session_recap':
        // NOTE: most_wins_player/count is deliberately OMITTED. It's a bare win count
        // with no games-played denominator, and the editor repeatedly inflated it into
        // a record it doesn't support ("3-for-3", "the only player to win", "night-high
        // 3 wins"). top_performer (by avg +/-) carries the "who led" hook safely.
        // undefeated_player is pruned when null (it only fires on a 3+ game sweep).
        tonight = {
          games: b.total_games,
          players: b.total_players,
          total_points: b.total_points,
          closest_game: b.closest_game,
          biggest_blowout: b.biggest_blowout,
          top_performer: b.top_performer,
          top_performer_avg_plus_minus: b.top_performer_avg_pm,
          undefeated_player: b.undefeated_player,
        }
        break
      case 'defensive_battle':
      case 'shootout': {
        // Attribute the winning side so the editor never assigns direction to a bare
        // team1-team2 score. Higher score wins; equal is a tie.
        const t1 = b.team1_score as number
        const t2 = b.team2_score as number
        const t1p = (b.team1_players as string[]) ?? []
        const t2p = (b.team2_players as string[]) ?? []
        let result: string
        if (t1 === t2) {
          result = `${t1p.join('/')} tied ${t2p.join('/')} ${t1}-${t2}`
        } else {
          const [winP, loseP, winS, loseS] = t1 > t2 ? [t1p, t2p, t1, t2] : [t2p, t1p, t2, t1]
          result = `${winP.join('/')} beat ${loseP.join('/')} ${winS}-${loseS}`
        }
        tonight = { game_number: b.game_number, result, combined: b.combined }
        break
      }
      case 'upset': {
        // Winner-attributed result plus a pre-formatted strength-gap fact — the
        // winners ARE the weaker team on paper, so both strings are copy-only.
        const winP = (b.winner_players as string[]) ?? []
        const loseP = (b.loser_players as string[]) ?? []
        const diff = b.rapm_diff as number
        tonight = {
          game_number: b.game_number,
          result: `${winP.join('/')} beat ${loseP.join('/')} ${b.winner_score}-${b.loser_score}`,
          upset: `the winners were the weaker team on paper — the losing side was stronger by ${diff.toFixed(2)} RAPM`,
        }
        break
      }
      case 'individual_streak':
      case 'cold_streak':
        // No rank: streak detectors carry an all-players rank, not the 5+-games
        // leaderboard figure, so we omit it rather than print a non-portal number.
        standing = { avg_plus_minus: b.avg_plus_minus }
        tonight = { streak: b.streak, streak_margins: b.streak_margins }
        break
      case 'perfect_session':
        standing = { avg_plus_minus: b.avg_plus_minus }
        tonight = { result: `${b.games}-0`, win_margins: b.won_game_margins }
        break
      case 'milestone': {
        // Every milestone fact is PRE-FORMATTED and COPY-ONLY — the editor must copy the
        // numbers verbatim, never derive or embellish them (a streak headline once read
        // "12 straight" off an 8-game streak). Counted milestones state before→after;
        // the streak states its exact length; anniversary copies its own phrasing.
        const hits = (b.milestones as MilestoneHit[]) ?? []
        const reached = hits.map((h) => {
          if (h.kind === 'game_count' || h.kind === 'win_count' || h.kind === 'attendance') {
            return `${h.label} — ${h.before} coming into tonight, ${h.after} after`
          }
          if (h.kind === 'personal_best_streak') {
            // Copy verbatim: exactly `${h.after}` straight wins, prior best `${h.before}`.
            return `new personal best — won ${h.after} games in a row tonight (previous best ${h.before}); use exactly ${h.after}`
          }
          return h.detail ? `${h.label} (${h.detail})` : h.label
        })
        tonight = { milestones_reached_tonight: reached }
        standing = {
          career_record:
            b.career_wins !== null && b.career_losses !== null
              ? `${b.career_wins}-${b.career_losses}`
              : null,
          win_pct: pctWhole(b.win_pct as number | null),
          avg_plus_minus: b.avg_plus_minus,
        }
        break
      }
      default:
        standing = { facts: c.headline_hint }
    }

    entries.push({ type: c.narrative_type, players, tonight: prune(tonight), standing: prune(standing) })
  }
  return entries
}

// ---------------------------------------------------------------------------
// Pipeline: session id -> candidates -> slate. Read-only.
// ---------------------------------------------------------------------------

export type RundownInput =
  | { status: 'not_found' }
  | { status: 'no_games' }
  | {
      status: 'ok'
      session: RawSession
      candidates: NarrativeCandidate[]
      playerMap: Map<string, PlayerName>
      slate: SlateEntry[]
      substance: Substance
      cap: number
    }

export async function buildRundownInput(
  db: SupabaseClient,
  universeId: string,
  sessionId: string,
): Promise<RundownInput> {
  // Phase 1: the session and its games (game ids are needed for phase 2).
  const [sessionRes, gamesRes] = await Promise.all([
    db.from('sessions').select('*').eq('universe_id', universeId).eq('id', sessionId).single(),
    db.from('games').select('*').eq('universe_id', universeId).eq('session_id', sessionId),
  ])
  if (sessionRes.error || !sessionRes.data) return { status: 'not_found' }

  const session = sessionRes.data as unknown as RawSession
  const games = (gamesRes.data as unknown as RawGame[]) ?? []
  const gameIds = games.map((g) => g.id)
  if (gameIds.length === 0) return { status: 'no_games' }

  // Phase 2: everything else, in parallel. The rolling-form window is anchored
  // to THIS session's date ([session_date - 30d, session_date]), so regenerating
  // an older edition stays faithful to that run's era.
  const windowStart = new Date(new Date(session.session_date + 'T12:00:00').getTime() - 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .split('T')[0]

  const [
    gamePlayersRes,
    playerStatsRes,
    gameLogRes,
    teammateRes,
    opponentRes,
    gameStrengthRes,
    sessionsOrderRes,
  ] = await Promise.all([
    db.from('game_players').select('*, players(id, name, nickname)').in('game_id', gameIds),
    db.from('player_stats_full').select('*').eq('universe_id', universeId),
    db
      .from('player_game_log')
      .select('player_id,game_id,session_date,player_team,winning_team,plus_minus,is_win')
      .eq('universe_id', universeId)
      .gte('session_date', windowStart)
      .lte('session_date', session.session_date)
      .order('session_date', { ascending: true }),
    db.from('teammate_stats').select('*').eq('universe_id', universeId),
    db.from('opponent_stats').select('*').eq('universe_id', universeId),
    db.from('game_team_strength').select('*').in('game_id', gameIds),
    // Session chronology for milestone before/after. session_date alone can't
    // order two sessions on the SAME day, so order by (date, created_at).
    db.from('sessions').select('id,session_date,created_at').eq('universe_id', universeId),
  ])

  const gamePlayers = (gamePlayersRes.data as unknown as RawGamePlayer[]) ?? []
  const playerStats = (playerStatsRes.data as unknown as PlayerStatsFull[]) ?? []
  const gameLog = (gameLogRes.data as unknown as GameLogRow[]) ?? []
  const teammateStats = (teammateRes.data as unknown as TeammateStatRow[]) ?? []
  const opponentStats = (opponentRes.data as unknown as OpponentStatRow[]) ?? []
  const gameStrength = (gameStrengthRes.data as unknown as GameStrengthRow[]) ?? []

  const sessionsOrderRows =
    (sessionsOrderRes.data as unknown as { id: string; session_date: string; created_at: string }[]) ?? []
  const sessionOrderKey = new Map<string, string>(
    sessionsOrderRows.map((s) => [s.id, `${s.session_date}#${s.created_at}#${s.id}`]),
  )

  // Lookup maps
  const sessionPlayerIds = new Set(gamePlayers.map((gp) => gp.player_id))
  const sessionGameIds = new Set(gameIds)

  const playerMap = new Map<string, PlayerName>()
  gamePlayers.forEach((gp) => {
    if (!playerMap.has(gp.player_id)) playerMap.set(gp.player_id, gp.players)
  })
  playerStats.forEach((ps) => {
    if (!playerMap.has(ps.player_id)) playerMap.set(ps.player_id, { name: ps.name, nickname: ps.nickname })
  })

  // Milestone history: the FULL career game log for tonight's players up to this
  // session's date. Paged because PostgREST caps at 1000 rows and a veteran can
  // exceed that. Ordered deterministically so paging is stable.
  const sessionPlayerIdList = Array.from(sessionPlayerIds)
  const milestoneHistory: MilestoneHistoryRow[] = []
  for (let from = 0; sessionPlayerIdList.length > 0; from += 1000) {
    const { data, error } = await db
      .from('player_game_log')
      .select('player_id,session_id,session_date,game_number,is_win,winning_team,game_id')
      .eq('universe_id', universeId)
      .in('player_id', sessionPlayerIdList)
      .lte('session_date', session.session_date)
      .order('player_id', { ascending: true })
      .order('session_date', { ascending: true })
      .order('game_number', { ascending: true })
      .order('game_id', { ascending: true })
      .range(from, from + 999)
    if (error || !data) break
    milestoneHistory.push(...(data as unknown as MilestoneHistoryRow[]))
    if (data.length < 1000) break
  }

  // Run every detector; one failing never blocks the others.
  const detectors: Array<() => NarrativeCandidate | null> = [
    () => detectHotDuo(sessionPlayerIds, teammateStats, playerMap, playerStats, gamePlayers, games),
    () => detectIndividualStreak(sessionPlayerIds, gameLog, playerMap, playerStats),
    () => detectColdStreak(sessionPlayerIds, gameLog, playerMap, playerStats),
    () => detectRivalry(sessionPlayerIds, opponentStats, playerMap, playerStats, gamePlayers, games),
    () => detectUpset(gameStrength, games, gamePlayers),
    () => detectClimber(sessionPlayerIds, playerStats, gameLog, sessionGameIds, playerMap),
    () => detectSessionRecap(games, gamePlayers, gameLog, sessionGameIds, playerStats, playerMap),
    () => detectDefensiveBattle(games, gamePlayers),
    () => detectShootout(games, gamePlayers),
    () => detectPerfectSession(gameLog, sessionGameIds, playerMap, playerStats),
    () => detectReturner(sessionPlayerIds, gameLog, sessionGameIds, playerStats, playerMap, session.session_date),
  ]

  const candidates: NarrativeCandidate[] = []
  for (const detector of detectors) {
    try {
      const result = detector()
      if (result) candidates.push(result)
    } catch {
      // Non-blocking: continue with other detectors
    }
  }

  // Milestones run separately: the only detector that can emit MULTIPLE
  // candidates (one per player who crossed a threshold tonight).
  try {
    candidates.push(
      ...detectMilestones(sessionPlayerIds, milestoneHistory, session, playerStats, playerMap, sessionOrderKey),
    )
  } catch {
    // Non-blocking
  }

  // A personal-best-streak milestone and the plain individual_streak are the SAME
  // hot streak. Handing the editor both invites it to blend the counts, so drop
  // the redundant individual_streak for any player with a PB-streak milestone.
  const pbStreakPlayers = new Set(
    candidates
      .filter((c) => c.narrative_type === 'milestone'
        && ((c.body_data as { milestones?: MilestoneHit[] }).milestones ?? []).some((h) => h.kind === 'personal_best_streak'))
      .map((c) => c.player_ids[0]),
  )
  if (pbStreakPlayers.size > 0) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (candidates[i].narrative_type === 'individual_streak' && pbStreakPlayers.has(candidates[i].player_ids[0])) {
        candidates.splice(i, 1)
      }
    }
  }

  // Substance signal: how much GENUINELY happened tonight. Only elevating events
  // (a milestone, a perfect sweep, a real upset) make a low-game night read full.
  const ELEVATING_EVENT_TYPES = new Set(['perfect_session', 'milestone', 'upset'])
  const notableTonightEvents = candidates
    .filter((c) => ELEVATING_EVENT_TYPES.has(c.narrative_type))
    .map((c) => c.narrative_type)

  // Explicit, non-printable lead signal for a marquee milestone (e.g. a 1000th game).
  const marqueeCand = candidates.find(
    (c) => c.narrative_type === 'milestone' && (c.body_data as { tier?: string }).tier === 'marquee',
  )
  let marqueeMilestone: string | undefined
  if (marqueeCand) {
    const bd = marqueeCand.body_data as { player_id?: string; milestones?: MilestoneHit[] }
    const p = bd.player_id ? playerMap.get(bd.player_id) : undefined
    const label = bd.milestones?.[0]?.label
    if (p && label) marqueeMilestone = `${displayName(p)} reached their ${label} tonight`
  }

  const substance: Substance = {
    games_tonight: games.length,
    notable_tonight_event_count: notableTonightEvents.length,
    notable_tonight_events: notableTonightEvents,
    ...(marqueeMilestone ? { marquee_milestone: marqueeMilestone } : {}),
  }

  // The cap is applied to the editor's OUTPUT, not its input: the editor sees the
  // full slate so dedup and lead choice stay intact (input-capping was tried and
  // made it double-feature one player).
  const cap = candidateCap(substance.games_tonight, substance.notable_tonight_event_count)

  return { status: 'ok', session, candidates, playerMap, slate: buildSlate(candidates, playerMap), substance, cap }
}
