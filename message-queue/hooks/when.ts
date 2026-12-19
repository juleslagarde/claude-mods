const DURATION = String.raw`\d+\s*(?:hours?|h)(?:\d+m?)?|\d+\s*(?:minutes?|mins?|m)`
const CLOCK = String.raw`(?:tomorrow\s+)?\d{1,2}(?::\d{2}|h(?:\d{2})?)`

const durationMs = (text: string) => {
  const hours = /^(\d+)\s*h(?:ours?)?(\d+)?/.exec(text)
  const minutes = hours ? Number(hours[1]) * 60 + Number(hours[2] ?? 0) : Number(/^\d+/.exec(text)![0])
  return minutes * 60_000
}

const clockTime = (text: string, now: number) => {
  const [, tomorrow, h, m] = /^(tomorrow\s+)?(\d{1,2})[:h](\d{2})?$/.exec(text)!
  if (Number(h) > 23 || Number(m ?? 0) > 59) return undefined
  const at = new Date(now)
  at.setHours(Number(h), Number(m ?? 0), 0, 0)
  // A time already past today means the next day's.
  if (tomorrow || at.getTime() <= now) at.setDate(at.getDate() + 1)
  return at.getTime()
}

/**
 * The moment a typed time stands for, or undefined when it is none: `14:30`,
 * `14h30`, `tomorrow 9:00`, or a delay: `+20m`, `in 1h30`. `20m` alone is a
 * delay too; `2h` alone is two o'clock.
 */
export const parseWhen = (typed: string, now: number): number | undefined => {
  const text = typed.trim().toLowerCase()
  const delay = new RegExp(`^(?:\\+|in\\s+)\\s*(${DURATION})$`).exec(text)?.[1]
    ?? /^\d+\s*(?:minutes?|mins?|m)$/.exec(text)?.[0]
  if (delay) return now + durationMs(delay)
  const clock = new RegExp(`^(?:at\\s+)?(${CLOCK})$`).exec(text)?.[1]
  return clock ? clockTime(clock, now) : undefined
}

/** Splits `at 14:30 <message>` or `in 20m <message>`; no time, the text as it is. */
export const splitWhen = (typed: string, now: number): { text: string; at?: number } => {
  const found = new RegExp(`^((?:in\\s+(?:${DURATION}))|(?:at\\s+${CLOCK}))\\s+(\\S[\\s\\S]*)$`, 'i').exec(typed)
  const at = found ? parseWhen(found[1]!, now) : undefined
  return at === undefined ? { text: typed } : { text: found![2]!, at }
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** `14:30`, with the day in front when it is not today. */
export const formatWhen = (at: number, now: number) => {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === new Date(now).toDateString() ? time : `${DAYS[d.getDay()]} ${time}`
}
