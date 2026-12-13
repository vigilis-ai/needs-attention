// Invented turn endings (tests/samples/turn-endings.mjs) must still make the card stored with
// each, and detection must keep getting right every sample it gets right today.
import { expect, test } from 'claude-code/testing'
import samples from './samples/turn-endings.mjs'
import { expectOf } from './fixtures/expect.ts'

test('detection still makes the stored card for every invented sample', async () => {
  const changed = (samples as any[]).filter(s => JSON.stringify(expectOf(s.text)) !== JSON.stringify(s.expect)).map(s => `${s.id} ${s.note}`)
  expect(changed).toEqual([])
})

test('every sample not marked as a miss gets the card a person would want', async () => {
  const wrong = (samples as any[]).filter(s => !s.miss && expectOf(s.text).card !== s.want).map(s => `${s.id} ${s.note}`)
  expect(wrong).toEqual([])
  expect((samples as any[]).filter(s => !s.miss).length).toBeGreaterThan(25)
})
