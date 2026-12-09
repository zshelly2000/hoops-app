// The Unlock track: what a young universe is building toward, and how close
// it is. Pure logic, shared in spirit with hoops-stats `lib/unlocks.ts`
// (keep the two in sync). Thresholds reuse the floors already in the code so
// nothing is gated twice.

/** A universe is "young" while it has fewer than this many sessions. */
export const YOUNG_UNIVERSE_SESSIONS = 10

/** Leaderboard minimum games: normal, and while the universe is young. */
export const LEADERBOARD_MIN_GAMES = 10
export const YOUNG_LEADERBOARD_MIN_GAMES = 5

/**
 * Past this many games the track is treated as complete without counting
 * pairs, so a big universe (Sac) never pulls its full game log for a card it
 * won't show. Every pair/trio floor below is reached long before this.
 */
export const UNLOCK_TRACK_MAX_GAMES = 300

export function isYoungUniverse(sessions: number): boolean {
  return sessions < YOUNG_UNIVERSE_SESSIONS
}

export function leaderboardMinGames(sessions: number): number {
  return isYoungUniverse(sessions) ? YOUNG_LEADERBOARD_MIN_GAMES : LEADERBOARD_MIN_GAMES
}

/** One row per player per game: which team they were on. */
export interface UnlockLogRow {
  game_id: string
  player_id: string
  player_team: number
}

export interface UnlockCounts {
  /** Players with 5+ games. */
  playersAtFive: number
  /** Most games any two players have shared as teammates. */
  bestPair: number
  /** Most games any three players have shared as teammates. */
  bestTrio: number
}

export interface UnlockStep {
  id: string
  name: string
  goal: string
  current: number
  target: number
  unit: string
  unlocked: boolean
}

interface StepDef {
  id: string
  name: string
  goal: string
  target: number
  unit: string
  measure: (c: UnlockCounts) => number
}

// Ordered by when a typical run reaches them. RAPM and the Simulator join
// this list with the early-RAPM build.
const STEPS: StepDef[] = [
  {
    id: 'leaderboard',
    name: 'Ranked leaderboard',
    goal: '4 players reach 5 games',
    target: 4,
    unit: 'players',
    measure: (c) => c.playersAtFive,
  },
  {
    id: 'bff',
    name: 'BFF & Nemesis',
    goal: 'Two teammates share 5 games',
    target: 5,
    unit: 'games',
    measure: (c) => c.bestPair,
  },
  {
    id: 'duos',
    name: 'Duo rankings',
    goal: 'Two teammates share 10 games',
    target: 10,
    unit: 'games',
    measure: (c) => c.bestPair,
  },
  {
    id: 'trios',
    name: 'Trio rankings',
    goal: 'Three teammates share 10 games',
    target: 10,
    unit: 'games',
    measure: (c) => c.bestTrio,
  },
  {
    id: 'running-mates',
    name: 'Running Mates',
    goal: 'Two teammates share 25 games',
    target: 25,
    unit: 'games',
    measure: (c) => c.bestPair,
  },
]

export function countUnlockProgress(rows: UnlockLogRow[]): UnlockCounts {
  const gamesByPlayer = new Map<string, number>()
  const sides = new Map<string, string[]>()
  for (const r of rows) {
    gamesByPlayer.set(r.player_id, (gamesByPlayer.get(r.player_id) ?? 0) + 1)
    const key = `${r.game_id}:${r.player_team}`
    const side = sides.get(key)
    if (side) side.push(r.player_id)
    else sides.set(key, [r.player_id])
  }

  const pairs = new Map<string, number>()
  const trios = new Map<string, number>()
  let bestPair = 0
  let bestTrio = 0
  for (const side of Array.from(sides.values())) {
    const ids = Array.from(new Set(side)).sort()
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const pk = `${ids[i]}|${ids[j]}`
        const pn = (pairs.get(pk) ?? 0) + 1
        pairs.set(pk, pn)
        if (pn > bestPair) bestPair = pn
        for (let k = j + 1; k < ids.length; k++) {
          const tk = `${pk}|${ids[k]}`
          const tn = (trios.get(tk) ?? 0) + 1
          trios.set(tk, tn)
          if (tn > bestTrio) bestTrio = tn
        }
      }
    }
  }

  let playersAtFive = 0
  gamesByPlayer.forEach((n) => {
    if (n >= 5) playersAtFive++
  })
  return { playersAtFive, bestPair, bestTrio }
}

/** Every step with its progress. Pass null counts for a universe past the cap. */
export function buildUnlockTrack(counts: UnlockCounts | null): UnlockStep[] {
  return STEPS.map((s) => {
    const current = counts ? Math.min(s.measure(counts), s.target) : s.target
    return {
      id: s.id,
      name: s.name,
      goal: s.goal,
      current,
      target: s.target,
      unit: s.unit,
      unlocked: current >= s.target,
    }
  })
}

/** The next steps to show on the card; empty once everything is unlocked. */
export function nextUnlocks(track: UnlockStep[], limit = 2): UnlockStep[] {
  return track.filter((s) => !s.unlocked).slice(0, limit)
}

/** GET /api/unlocks */
export interface UnlocksResponse {
  sessions: number
  games: number
  young: boolean
  steps: UnlockStep[]
}
