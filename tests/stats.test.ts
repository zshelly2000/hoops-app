import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatAvgPlusMinus, formatPlusMinus, formatWinPct, rankPlayers } from '@/lib/stats'
import type { PlayerStats } from '@/lib/types'

test('formatters handle null and sign', () => {
  assert.equal(formatWinPct(null), '—')
  assert.equal(formatWinPct(0.5), '50.0%')
  assert.equal(formatPlusMinus(3.14), '+3.1')
  assert.equal(formatPlusMinus(-2.06), '-2.1')
  assert.equal(formatPlusMinus(0), '+0.0')
  assert.equal(formatAvgPlusMinus(1.234), '+1.23')
  assert.equal(formatAvgPlusMinus(null), '—')
})

test('rankPlayers applies the min-games filter and sorts by avg +/-', () => {
  const p = (id: string, gp: number, avg: number | null) =>
    ({ player_id: id, games_played: gp, avg_plus_minus: avg }) as unknown as PlayerStats
  const ranked = rankPlayers([p('a', 12, 1), p('b', 3, 9), p('c', 20, 4), p('d', 10, null)], 10)
  assert.deepEqual(ranked.map((x) => x.player_id), ['c', 'a', 'd'])
})
