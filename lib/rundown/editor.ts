// The Rundown editor: one Claude call that turns the slate into an edition.
//
// The model returns JSON constrained to EDITION_SCHEMA (structured outputs), so
// the response always parses. If the call fails or the model declines, the
// caller falls back to a plain recap built from the slate. There is no salvage
// parsing and no retry loop here: the SDK retries transient API errors itself.

import Anthropic from '@anthropic-ai/sdk'
import type { NarrativeCandidate } from '@/lib/types'
import { displayName } from './engine'
import type { EditionStory, PlayerName, RawSession, SlateEntry, Substance } from './engine'

export const EDITOR_MODEL = 'claude-opus-5-5'

// 'medium' is Opus 5.5's default; stated explicitly so a model upgrade can't
// silently change it. Raise only if an eval run shows the rules slipping.
const EDITOR_EFFORT = 'medium' as const

export const KNOWN_TYPES = [
  'hot_duo', 'individual_streak', 'cold_streak', 'rivalry', 'upset', 'climber',
  'milestone', 'session_recap', 'defensive_battle', 'shootout',
  'perfect_session', 'returner',
] as const

export interface Edition {
  standfirst?: string
  lead: EditionStory
  secondaries: EditionStory[]
}

const storySchema = (bodyHint: string) => ({
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: [...KNOWN_TYPES],
      description: 'The candidate type this story is built from.',
    },
    headline: { type: 'string', description: 'Headline, 8 words max, sentence case, no exclamation points.' },
    body: { type: 'string', description: bodyHint },
  },
  required: ['type', 'headline', 'body'],
  additionalProperties: false,
})

const EDITION_SCHEMA = {
  type: 'object',
  properties: {
    standfirst: {
      type: 'string',
      description: 'Optional one-line deck for the whole edition. Omit if nothing earns it.',
    },
    lead: { ...storySchema('Lead body: 4-5 sentences. Let it breathe.'), description: 'The single front-page story, chosen by newsworthiness.' },
    secondaries: {
      type: 'array',
      description: 'Tighter supporting stories. Each covers a DIFFERENT player/storyline than the lead and each other.',
      items: storySchema('Secondary body: 2 sentences max.'),
    },
  },
  required: ['lead', 'secondaries'],
  additionalProperties: false,
}

export const EDITORIAL_SYSTEM = `This is pickup basketball — informal, self-organized, no coaches, no refs. Teams are picked fresh every game; there are no permanent rosters. Someone built a real stats system for this group, so every number means more than it would casually.

You are the EDITOR of "The Rundown," a post-run column in the tradition of Zach Lowe — sharp, specific, human, never purple. You are handed the full slate of candidate storylines from ONE night's run and you build ONE edition: pick the lead, write it, and add tight secondaries.

CLARITY, SPECIFICITY, PUNCH: every sentence is immediately understood by someone who wasn't there; every sentence carries a concrete number or fact; write like Lowe texting about the game, not a literary essay.

EDITORIAL JUDGMENT:
- Pick the LEAD by newsworthiness and human interest, NOT by any ordering in the slate. A long near-even rivalry or an elite duo usually outranks a routine recap.
- Lead body: 4-5 sentences, let it breathe. Secondary bodies: 2 sentences maximum.

MILESTONES: some slate entries (type "milestone") are milestones CROSSED this run — a career-game or career-win count, a session-attendance count, a years-since-first-game anniversary, or a personal-best win streak. Always give a milestone story the type "milestone". Each is a genuine tonight crossing: state it using the "coming into tonight" count ("his 500th game, with 496 in the bank before tip-off"), NEVER as a current total and NEVER as something reached on an earlier night. If "Tonight's substance" flags a marquee milestone (e.g. a 1000th career game), that is rare, lead-worthy news and should usually TAKE THE LEAD over a standing rivalry or duo — it is exactly the fresh event that outranks the evergreen. Lesser milestones are strong secondaries, or the lead on a quiet night. When one player reached more than one milestone tonight, tell them as ONE story ("his 200th game and 100th win on the same night").

DEDUP (hard rule): the player who anchors the LEAD must NOT also anchor a secondary. If a secondary candidate centers on a lead player, fold its angle into the lead or drop it. Each player is the subject of at most ONE story (being named in a game's lineup doesn't count). This holds ACROSS story types: if a player both crossed a milestone and is half of a rivalry (or any two storylines), they still get ONE story — fold the milestone into it or pick the stronger angle, never two stories for the same person.

LENGTH DISCIPLINE (hard rule): the number and length of stories must reflect how much GENUINELY happened tonight. Do NOT pad toward a story count by leaning on standing context (rivalry history, career records, ranks) — manufacturing volume is the same dishonesty as manufacturing drama. Let "Tonight's substance" set a CEILING on how many stories you may emit, then write FEWER than the ceiling whenever the genuine material runs out:
  • games_tonight 3 or fewer → ceiling of 2 stories (often the lead alone is the honest edition).
  • games_tonight 4 to 6 → ceiling of 3 stories.
  • games_tonight 7 or more → ceiling of 4 stories.
  • notable_tonight_event_count raises the ceiling by one (a milestone / perfect sweep / real upset makes even a low-game night read full).
The ceiling is a maximum, never a target — a rivalry's career history, a returner's old record, and a numbers recap are NOT three nights' worth of news on a two-game night. A quieter night must therefore read VISIBLY shorter than a busier one, never the same length. This is judgment within the ceiling: weigh substance the way you weigh newsworthiness.

HARD FACT RULES (violating these breaks the feature):
- Each slate entry splits "tonight" facts from "standing" (all-time / context) facts. NEVER blur the two. A standing record is not a tonight event.
- BANNED INFERENCE — duos: if a duo entry has tonight.teamed_up_tonight = false, you MUST NOT imply they played together, "reunited," "reconnected," or did anything "tonight." Their record together is STANDING context only — a season-long fact, never a tonight reunion.
- BANNED INFERENCE — rankings: any rank in the slate is a STALE nightly snapshot. NEVER say tonight changed someone's rank or that they "climbed" tonight. State a current rank only as a standing fact.
- BANNED INFERENCE — standing deltas: a standing total (series record, series margin, career W-L, games count) ALREADY reflects everything including tonight. Tonight's result does NOT move it. NEVER say a margin "is now down to," "narrows to," "cut to," "trims to one," or a record "improves to," "climbs to" because of tonight. Copy the margin/record from the slate field verbatim ("series_lead_margin": 2 means by two, full stop) — do not add or subtract tonight's game from it.
- BANNED INFERENCE — tonight meeting count: state how many times a pair met/played tonight ONLY from the "meetings_tonight" field; never infer it. The "result" shown is ONE representative meeting, NOT the whole tonight head-to-head — never imply that single result covers all of tonight's meetings, and never claim a count ("met twice," "their two games") unless meetings_tonight says so.
- Use ONLY the numbers in the slate. Never invent, round, or extrapolate a stat.
- ABSENCE IS NOT A FACT: state only what the slate contains. NEVER narrate the absence of something — no "nobody went undefeated," "no one swept," "nobody hit a milestone," "no ties tonight," "no blowouts," "the lone blowout." If a fact is not in an entry, it did not happen for you; say nothing about it.
- NO ALL-TIME OR CROSS-FIELD SUPERLATIVES: a superlative ("closest," "biggest," "tightest," "highest," "lowest," "most," "longest-running") is allowed ONLY for tonight and ONLY when a slate field states it (a recap's biggest_blowout / closest_game, a defensive battle's lowest-scoring game). NEVER assert a career or all-time superlative — "their closest meeting ever," "tightest of 160 games," "first time in months," "lowest-scoring all year." And NEVER rank one slate entry against others that aren't there — "the longest-running feud in the group," "the group's best duo": you see ONE rivalry / ONE duo, not the field, so you cannot know it leads the group. The slate carries aggregate standing totals (e.g. a 79-81 series count) but NO per-game history and NO cross-pair comparison. Do not extrapolate a superlative from an aggregate.

STYLE:
- First names only. Always cite specific numbers. Headlines: 8 words max, sentence case (capitalize only the first word and names), no exclamation points. No clichés. No gendered language — use "players," "the group," or names; never "guys," "men," or "brothers."
- Reference the run by day/date ("Wednesday's run," "on June 10th"), never a venue name.
- Banned phrases: "has been playing well," "continues to impress," "is having a great," "made his presence felt," "stepped up," "showed up," "put on a show," "not just," "not only," "but also," "it is not X it is Y," and any abstract noun used where a concrete fact would be sharper.
- Banned word family — "edge" in ALL forms, verb AND noun: never write "edge," "edges," "edged," "edging," "the edge," or "had the edge." For a close win use instead: "took it," "held off," "outlasted," "nipped," "slipped past," "survived." For a decisive win use: "beat," "downed," "rolled past," "handled."
- NEVER use the internal words "slate," "candidate," "entry," or "standing" in the prose — those are your working terms, not the reader's. Write naturally ("the night's biggest gap," not "the slate's lone blowout").

Return the edition as JSON matching the provided schema: an optional standfirst, exactly one lead, and zero or more secondaries.`

export function buildEditorPrompt(slate: SlateEntry[], substance: Substance, session: RawSession): string {
  const runLabel = new Date(session.session_date + 'T12:00:00').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
  })
  return `Build the edition for ${runLabel}'s run.

Tonight's substance (editorial guidance for SIZING the edition — NOT facts to print):
${JSON.stringify(substance, null, 2)}

Candidate slate (JSON). Each entry separates "tonight" facts from "standing"/all-time context — never blur the two. Every field here is a present, true fact; if something is not in an entry, it did not happen — do not narrate its absence:
${JSON.stringify(slate, null, 2)}`
}

let client: Anthropic | null = null
function getClient(): Anthropic {
  // Reads ANTHROPIC_API_KEY from the environment.
  client ??= new Anthropic({ timeout: 50_000 })
  return client
}

export interface EditorResult {
  edition: Edition | null
  // Why there is no edition, for logs and the eval script.
  failure?: string
  usage?: { input_tokens: number; output_tokens: number }
  servedBy?: string
}

// One structured-output request. Never throws.
export async function generateEdition(
  slate: SlateEntry[],
  substance: Substance,
  session: RawSession,
): Promise<EditorResult> {
  try {
    const response = await getClient().beta.messages.create({
      model: EDITOR_MODEL,
      max_tokens: 16000,
      // If a safety classifier declines, the API re-runs the request on a
      // fallback model inside the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: EDITOR_EFFORT,
        format: { type: 'json_schema', schema: EDITION_SCHEMA },
      },
      system: EDITORIAL_SYSTEM,
      messages: [{ role: 'user', content: buildEditorPrompt(slate, substance, session) }],
    })

    const usage = { input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens }
    if (response.stop_reason === 'refusal') return { edition: null, failure: 'refusal', usage }
    if (response.stop_reason === 'max_tokens') return { edition: null, failure: 'max_tokens', usage }

    const text = response.content.find((b) => b.type === 'text')
    if (!text || text.type !== 'text') return { edition: null, failure: 'no text block', usage }

    const edition = JSON.parse(text.text) as Edition
    return { edition, usage, servedBy: response.model }
  } catch (err) {
    const failure = err instanceof Anthropic.APIError ? `api ${err.status}: ${err.message}` : String(err)
    return { edition: null, failure }
  }
}

// Last-resort edition built WITHOUT the model, from the session_recap
// candidate's facts. Plain, but factual: a bare recap beats an empty Rundown.
export function buildFallbackEdition(candidates: NarrativeCandidate[]): Edition | null {
  const recap = candidates.find((c) => c.narrative_type === 'session_recap')
  if (!recap) return null

  const b = recap.body_data as Record<string, unknown>
  const games = Number(b.total_games ?? 0)
  const players = Number(b.total_players ?? 0)
  const points = Number(b.total_points ?? 0)

  let body = `${players} player${players === 1 ? '' : 's'} ran ${games} game${games === 1 ? '' : 's'} for ${points} total points.`
  if (typeof b.top_performer === 'string' && b.top_performer_avg_pm != null) {
    const pm = Number(b.top_performer_avg_pm)
    body += ` ${b.top_performer} led the night at ${pm >= 0 ? '+' : ''}${pm} average plus-minus.`
  }
  if (typeof b.closest_game === 'string' && b.closest_game !== 'N/A') {
    body += ` The closest game finished ${b.closest_game}.`
  }

  return {
    lead: { type: 'session_recap', headline: `${games}-game run recap`, body },
    secondaries: [],
  }
}

export interface NarrativeInsert {
  universe_id: string
  session_id: string
  narrative_type: string
  angle_used: string
  tone_used: string
  headline: string
  body: string
  is_lead: boolean
  priority: number
  player_ids: string[]
  raw_data: Record<string, unknown>
}

// Turn an edition into narratives rows: apply the substance cap to the
// editor's OUTPUT and map each story back to its source candidate so the box
// score, OG avatars, and leaderboard links keep their player_ids and raw facts.
export function editionToRows(
  edition: Edition,
  candidates: NarrativeCandidate[],
  playerMap: Map<string, PlayerName>,
  cap: number,
  universeId: string,
  sessionId: string,
): NarrativeInsert[] {
  const byType = new Map(candidates.map((c) => [c.narrative_type, c]))
  const milestoneCands = candidates.filter((c) => c.narrative_type === 'milestone')
  const firstNameOf = (pid: string | undefined): string => {
    const nm = pid ? playerMap.get(pid) : undefined
    return nm ? displayName(nm).split(' ')[0] : ''
  }
  // Every type appears at most once EXCEPT 'milestone' (one per player). For
  // those, match the candidate whose first name is in the HEADLINE: bodies list
  // lineups and would false-match a teammate.
  const resolveSrc = (type: string, headline: string): NarrativeCandidate | undefined => {
    if (type === 'milestone' && milestoneCands.length > 1) {
      const hit = milestoneCands.find((c) => {
        const fn = firstNameOf(c.player_ids[0])
        return fn !== '' && new RegExp(`\\b${fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(headline)
      })
      return hit ?? milestoneCands[0]
    }
    return byType.get(type)
  }

  // Keep the lead plus the editor's top (cap - 1) secondaries, in its own order.
  // On a thin night this can drop a true story: a deliberate trade for a lean read.
  const stories = [
    { ...edition.lead, is_lead: true },
    ...edition.secondaries.slice(0, Math.max(0, cap - 1)).map((s) => ({ ...s, is_lead: false })),
  ]

  return stories.map((story, idx) => {
    const src = resolveSrc(story.type, story.headline)
    return {
      universe_id: universeId,
      session_id: sessionId,
      narrative_type: story.type,
      angle_used: 'editorial',
      tone_used: 'editorial',
      headline: story.headline,
      body: story.body,
      is_lead: story.is_lead,
      priority: 100 - idx, // preserve the editor's chosen order (lead first)
      player_ids: src?.player_ids ?? [],
      raw_data: src?.body_data ?? {},
    }
  })
}

