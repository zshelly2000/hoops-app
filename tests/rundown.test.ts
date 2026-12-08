import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildFallbackEdition, editionToRows, type Edition } from '@/lib/rundown/editor'
import { checkEdition } from '@/lib/rundown/checks'
import type { NarrativeCandidate } from '@/lib/types'

const cand = (type: string, playerIds: string[], body: Record<string, unknown> = {}): NarrativeCandidate => ({
  narrative_type: type,
  headline_hint: '',
  body_data: body,
  player_ids: playerIds,
  priority: 0,
  angle_options: [],
})

const story = (type: string, headline: string, body = 'One sentence.') => ({ type, headline, body })

test('editionToRows keeps the lead and trims secondaries to the cap', () => {
  const edition: Edition = {
    lead: story('rivalry', 'Lead story'),
    secondaries: [story('hot_duo', 'Second'), story('upset', 'Third'), story('climber', 'Fourth')],
  }
  const rows = editionToRows(edition, [cand('rivalry', ['p1', 'p2'])], new Map(), 2, 'u', 's')
  assert.equal(rows.length, 2)
  assert.equal(rows[0].is_lead, true)
  assert.deepEqual(rows[0].player_ids, ['p1', 'p2'])
  assert.deepEqual(rows.map((r) => r.priority), [100, 99])
  assert.deepEqual(rows[1].player_ids, []) // no hot_duo candidate to map back to
})

test('editionToRows matches milestone stories by the first name in the headline', () => {
  const players = new Map([
    ['zach', { name: 'Zach Shelly', nickname: null }],
    ['james', { name: 'James Doe', nickname: null }],
  ])
  const cands = [cand('milestone', ['zach']), cand('milestone', ['james'])]
  const edition: Edition = {
    // The body names Zach in a lineup; matching must use the headline.
    lead: story('milestone', "James reaches 500 games", 'James and Zach both played.'),
    secondaries: [],
  }
  const rows = editionToRows(edition, cands, players, 3, 'u', 's')
  assert.deepEqual(rows[0].player_ids, ['james'])
})

test('buildFallbackEdition writes a factual recap from the session_recap candidate', () => {
  const fb = buildFallbackEdition([
    cand('session_recap', [], { total_games: 5, total_players: 10, total_points: 210, closest_game: '15-13' }),
  ])
  assert.ok(fb)
  assert.equal(fb.lead.headline, '5-game run recap')
  assert.match(fb.lead.body, /10 players ran 5 games for 210 total points\. The closest game finished 15-13\./)
  assert.equal(buildFallbackEdition([cand('rivalry', [])]), null)
})

test('checkEdition catches the mechanical style rules', () => {
  const bad: Edition = {
    lead: story('rivalry', 'Zach edged James in a wild nine word headline here!'),
    secondaries: [story('hot_duo', 'Duo', 'One. Two. Three.')],
  }
  const result = checkEdition(bad, 1)
  assert.equal(result.ok, false)
  const all = result.problems.join('\n')
  assert.match(all, /cap of 1/)
  assert.match(all, /headline is \d+ words/)
  assert.match(all, /exclamation/)
  assert.match(all, /banned word "edged"/)
  assert.match(all, /3 sentences/)

  const good: Edition = { lead: story('rivalry', 'Zach held off James again', 'Zach won 15-13.'), secondaries: [] }
  assert.deepEqual(checkEdition(good, 2), { ok: true, problems: [] })

  // Title Case is flagged; names in a sentence-case headline are not.
  const titled: Edition = { lead: story('upset', 'The Weaker Five Takes Game 2, 9-8'), secondaries: [] }
  assert.match(checkEdition(titled, 2).problems.join('\n'), /Title Case/)
  const named: Edition = { lead: story('milestone', 'Justin reaches 500 games on Wednesday'), secondaries: [story('rivalry', 'Pav beats Aidan')] }
  assert.deepEqual(checkEdition(named, 2), { ok: true, problems: [] })
})
