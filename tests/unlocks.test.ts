import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUnlockTrack,
  countUnlockProgress,
  leaderboardMinGames,
  nextUnlocks,
  type UnlockLogRow,
} from '@/lib/unlocks'

// n games of the same two 3-player teams: a,b,c vs d,e,f
function games(n: number): UnlockLogRow[] {
  const rows: UnlockLogRow[] = []
  for (let g = 0; g < n; g++) {
    for (const p of ['a', 'b', 'c']) rows.push({ game_id: `g${g}`, player_id: p, player_team: 1 })
    for (const p of ['d', 'e', 'f']) rows.push({ game_id: `g${g}`, player_id: p, player_team: 2 })
  }
  return rows
}

test('leaderboard minimum is 5 while young, 10 from the 10th session', () => {
  assert.equal(leaderboardMinGames(0), 5)
  assert.equal(leaderboardMinGames(9), 5)
  assert.equal(leaderboardMinGames(10), 10)
  assert.equal(leaderboardMinGames(393), 10)
})

test('counts players at 5 games and best shared pair and trio', () => {
  assert.deepEqual(countUnlockProgress(games(4)), { playersAtFive: 0, bestPair: 4, bestTrio: 4 })
  assert.deepEqual(countUnlockProgress(games(12)), { playersAtFive: 6, bestPair: 12, bestTrio: 12 })
  // opponents never count as a pair
  const vs: UnlockLogRow[] = [
    { game_id: 'g', player_id: 'a', player_team: 1 },
    { game_id: 'g', player_id: 'b', player_team: 2 },
  ]
  assert.deepEqual(countUnlockProgress(vs), { playersAtFive: 0, bestPair: 0, bestTrio: 0 })
})

test('card shows the next two locked steps, capped at their target', () => {
  const day1 = nextUnlocks(buildUnlockTrack(countUnlockProgress(games(4))))
  assert.deepEqual(day1.map((s) => [s.id, s.current, s.target]), [['leaderboard', 0, 4], ['bff', 4, 5]])

  const later = nextUnlocks(buildUnlockTrack(countUnlockProgress(games(12))))
  assert.deepEqual(later.map((s) => [s.id, s.current, s.target]), [['running-mates', 12, 25]])
})

test('a universe past the cap shows no card', () => {
  assert.equal(nextUnlocks(buildUnlockTrack(null)).length, 0)
  assert.equal(nextUnlocks(buildUnlockTrack(countUnlockProgress(games(25)))).length, 0)
})
