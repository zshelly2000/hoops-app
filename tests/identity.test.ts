import { test } from 'node:test'
import assert from 'node:assert/strict'
import { displayToken, levenshtein, normalize, sameOnScreenIdentity } from '@/lib/identity'

test('normalize folds punctuation and spacing that would split one person in two', () => {
  assert.equal(normalize("D'Angelo"), normalize('DAngelo'))
  assert.equal(normalize('T.J.  Smith '), 'tj smith')
  assert.equal(normalize('D’Angelo'), 'dangelo') // curly apostrophe
  assert.notEqual(normalize('Jean-Luc'), normalize('Jean Luc')) // hyphens are kept on purpose
})

test('displayToken prefers nickname, else first name', () => {
  assert.equal(displayToken('Zach Shelly', null), 'Zach')
  assert.equal(displayToken('Zach Shelly', '  Z  '), 'Z')
  assert.equal(displayToken('Zach Shelly', '  '), 'Zach')
})

test('sameOnScreenIdentity flags records a human could not tell apart', () => {
  assert.ok(sameOnScreenIdentity({ name: 'Chris Paul', nickname: null }, { name: 'chris paul', nickname: null }))
  assert.ok(!sameOnScreenIdentity({ name: 'Chris Paul', nickname: 'CP' }, { name: 'Chris Paul', nickname: null }))
})

test('levenshtein distance', () => {
  assert.equal(levenshtein('', 'abc'), 3)
  assert.equal(levenshtein('kitten', 'sitting'), 3)
  assert.equal(levenshtein('same', 'same'), 0)
})
