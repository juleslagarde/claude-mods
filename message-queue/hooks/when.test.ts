import { expect, test } from 'claude-code/testing'

import { formatWhen, parseWhen, splitWhen } from './when'

const MIN = 60_000
const now = new Date(2026, 11, 19, 13, 0).getTime()
const on = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m).getTime()

test('times and delays are read', () => {
  expect(parseWhen('14:30', now)).toBe(on(19, 14, 30))
  expect(parseWhen('14h30', now)).toBe(on(19, 14, 30))
  expect(parseWhen('9:00', now)).toBe(on(20, 9))
  expect(parseWhen('tomorrow 14:30', now)).toBe(on(20, 14, 30))
  expect(parseWhen('+20m', now)).toBe(now + 20 * MIN)
  expect(parseWhen('20 min', now)).toBe(now + 20 * MIN)
  expect(parseWhen('+1h30', now)).toBe(now + 90 * MIN)
  expect(parseWhen('in 2 hours', now)).toBe(now + 120 * MIN)
  for (const bad of ['25:00', '14:75', 'soon', '12', '']) expect(parseWhen(bad, now)).toBeUndefined()
})

test('a time in front of a message is split off, ordinary text is left whole', () => {
  expect(splitWhen('at 14:30 run it', now)).toEqual({ text: 'run it', at: on(19, 14, 30) })
  expect(splitWhen('in 5 minutes run it', now)).toEqual({ text: 'run it', at: now + 5 * MIN })
  for (const text of ['in main.ts fix it', 'at 5 places fix it', 'in 3 months it expires', 'at 99:00 x']) {
    expect(splitWhen(text, now)).toEqual({ text })
  }
})

test('the day shows only when it is not today', () => {
  expect(formatWhen(on(19, 14, 5), now)).toBe('14:05')
  expect(formatWhen(on(20, 9), now)).toBe('sun 09:00')
})
