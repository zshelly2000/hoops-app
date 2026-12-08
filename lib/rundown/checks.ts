// Mechanical checks for an edition: the editorial rules a program can verify.
// Used by scripts/rundown-eval.ts and the unit tests. Judgment calls (lead
// choice, tone, the banned-inference rules) still need a human read.

import type { Edition } from './editor'

const BANNED_PHRASES = [
  'has been playing well', 'continues to impress', 'is having a great', 'made his presence felt',
  'stepped up', 'showed up', 'put on a show', 'not just', 'not only', 'but also',
]
const BANNED_WORDS = /\b(edge|edges|edged|edging|guys|men|brothers|slate|candidate|entry|standing)\b/i

export interface CheckResult {
  ok: boolean
  problems: string[]
}

// Sentence case capitalizes the first word and names only. Names make a pure
// capital count useless, so flag only when every word after the first is
// capitalized (3+ words): "The Weaker Five Takes Game 2" yes, "Pav beats Aidan" no.
function isTitleCase(headline: string): boolean {
  const rest = headline.split(/\s+/).slice(1).filter((w) => /^[A-Za-z][A-Za-z']+/.test(w))
  return rest.length >= 3 && rest.every((w) => /^[A-Z]/.test(w))
}

export function checkEdition(edition: Edition, cap: number): CheckResult {
  const problems: string[] = []
  const stories = [edition.lead, ...edition.secondaries]

  if (stories.length > cap) {
    // Not fatal (the route trims to the cap), but it means the editor ignored the ceiling.
    problems.push(`${stories.length} stories for a cap of ${cap} (route will trim)`)
  }

  stories.forEach((s, i) => {
    const label = i === 0 ? 'lead' : `secondary ${i}`
    const words = s.headline.trim().split(/\s+/).length
    if (words > 8) problems.push(`${label}: headline is ${words} words`)
    if (s.headline.includes('!')) problems.push(`${label}: exclamation point in headline`)
    if (isTitleCase(s.headline)) problems.push(`${label}: headline is Title Case (use sentence case)`)

    const text = `${s.headline} ${s.body}`
    const lower = text.toLowerCase()
    for (const phrase of BANNED_PHRASES) {
      if (lower.includes(phrase)) problems.push(`${label}: banned phrase "${phrase}"`)
    }
    const word = text.match(BANNED_WORDS)
    if (word) problems.push(`${label}: banned word "${word[0]}"`)

    const sentences = s.body.split(/(?<=[.!?])\s+/).filter(Boolean).length
    if (i > 0 && sentences > 2) problems.push(`${label}: ${sentences} sentences (max 2)`)
  })

  return { ok: problems.length === 0, problems }
}
