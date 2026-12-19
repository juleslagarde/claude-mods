import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'message-queue',
  component: 'Pane',
  requestId: 'message-queue',
  props: {
    title: 'Queue',
    isFocused: true,
    bodyColumns: 40,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const composer = { kind: 'composer' } as const
const typed = { origin: composer, presentation: { isFullscreen: true, columns: 120 } }

test('queued messages are listed, and send submits the selected one', async ($, on) => {
  mock.store(on)
  const sent: string[] = []
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'first thing', ...typed })
  await $.command.run({ command: 'queue', args: 'second thing', ...typed })

  // ctrl+x enter: queued, not sent.
  const waited = await $.prompt.submit({ text: 'third thing', wait: true, origin: composer })
  expect(waited.drop).toBeDefined()
  // A plain Enter goes through.
  await $.prompt.submit({ text: 'plain', wait: false, origin: composer })
  expect(sent).toEqual(['plain'])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /first thing/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /third thing/ })).toBeDefined()

  // The first is selected until another is picked.
  await ui.press({ key: 'send' })
  expect(sent).toEqual(['plain', 'first thing'])
  expect(await ui.find({ type: 'Text', text: /first thing/ })).toBeUndefined()

  await ui.press({ key: 'delete' })
  expect(await ui.find({ type: 'Text', text: /second thing/ })).toBeUndefined()

  await ui.press({ key: 'all' })
  expect(sent).toEqual(['plain', 'first thing', 'third thing'])
  expect((await ui.find({ type: 'Text', text: /Nothing queued/ }))).toBeDefined()
  await ui.unmount()
})

test('auto-send, when on, sends the next message as a turn ends in an answer', { options: { autoSend: true } }, async ($, on) => {
  mock.store(on)
  const sent: string[] = []
  let arrived = () => {}
  const firstSent = new Promise<void>(resolve => { arrived = resolve })
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: 'done' }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    arrived()
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'one', ...typed })
  await $.command.run({ command: 'queue', args: 'two', ...typed })

  await $.turn.complete({ answer: 'x', durationMs: 1, isAborted: true, turnId: 't1', reason: 'aborted' })
  expect(sent).toEqual([])
  await $.turn.complete({ answer: 'x', durationMs: 1, isAborted: false, turnId: 't2', reason: 'answer' })
  await firstSent
  expect(sent).toEqual(['one'])
})

test('auto-send is off by default', async ($, on) => {
  mock.store(on)
  const sent: string[] = []
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: 'done' }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'one', ...typed })
  await $.turn.complete({ answer: 'x', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  // A few round trips through the engine give a stray send time to land.
  for (const more of ['two', 'three', 'four']) await $.command.run({ command: 'queue', args: more, ...typed })
  expect(sent).toEqual([])
})

test('edit puts the text in the box and Enter saves it back in place, unsent', async ($, on) => {
  mock.store(on)
  const sent: string[] = []
  let box = ''
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
  on('prompt.fill', (_, e) => {
    box = e.text
    return { isFilled: true, text: box, cursor: box.length }
  })
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'one', ...typed })
  await $.command.run({ command: 'queue', args: 'two', ...typed })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'edit' })
  expect(box).toBe('one')

  const saved = await $.prompt.submit({ text: 'one, edited', wait: false, origin: composer })
  expect(saved.drop).toBeDefined()
  expect(sent).toEqual([])
  expect(await ui.find({ type: 'Text', text: /one, edited/ })).toBeDefined()

  // Saved in place: it is still the first, so send takes it.
  await ui.press({ key: 'send' })
  expect(sent).toEqual(['one, edited'])
  await ui.unmount()
})

test('the store is the truth: items saved by another window are kept, not overwritten', async ($, on) => {
  // A store another Claude Code window of the same folder writes to as well.
  const disk: Record<string, unknown> = {}
  on('store.get', (_, e) => ({ value: disk[e.key] }))
  on('store.set', (_, e) => {
    disk[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  mock.clock(on)
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'mine', ...typed })

  // The other window adds one after this one loaded the queue.
  const kept = disk['queue:/p'] as { id: string; text: string }[]
  disk['queue:/p'] = [...kept, { id: 'other', text: 'from the other window' }]

  // Adding here must not drop it.
  await $.command.run({ command: 'queue', args: 'mine again', ...typed })
  expect((disk['queue:/p'] as { text: string }[]).map(i => i.text)).toEqual([
    'mine',
    'from the other window',
    'mine again',
  ])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /from the other window/ })).toBeDefined()
  await ui.unmount()
})

const NOON = new Date(2026, 11, 19, 12, 0).getTime()
const MIN = 60_000

test('a timed message goes at its time, once, and not before', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on, { now: NOON })
  const sent: string[] = []
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'in 20m timed', ...typed })
  await $.command.run({ command: 'queue', args: 'untimed', ...typed })
  await clock.advance(19 * MIN)
  expect(sent).toEqual([])
  await clock.advance(2 * MIN)
  expect(sent).toEqual(['timed'])
  await clock.advance(5 * MIN)
  expect(sent).toEqual(['timed'])
})

test('missed messages are kept, and a -p run sends nothing', async ($, on) => {
  mock.store(on, {
    'queue:/p': [{ id: 'old', text: 'stale', at: NOON - 60 * MIN }],
    'queue:/q': [{ id: 'soon', text: 'due soon', at: NOON + MIN }],
  })
  const clock = mock.clock(on, { now: NOON })
  const sent: string[] = []
  const toasts: string[] = []
  on('session.id', () => ({ value: 's1' }))
  on('ui.toast', (_, e) => {
    toasts.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await clock.advance(MIN / 2)
  expect(sent).toEqual([])
  expect(toasts.length).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /missed 11:00 · stale/ })).toBeDefined()
  await ui.unmount()

  await $.session.start({ cwd: '/q', surface: null, isInteractive: false })
  await clock.advance(5 * MIN)
  expect(sent).toEqual([])
})

test('the pane sets a time and switches auto-send, which leaves timed messages alone', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on, { now: NOON })
  const sent: string[] = []
  on('session.id', () => ({ value: 's1' }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.focus', () => ({}))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: 'done' }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'one', ...typed })
  await $.command.run({ command: 'queue', args: 'two', ...typed })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'time-it' })
  await ui.input({ key: 'time', text: 'nonsense' })
  expect(await ui.find({ type: 'Input' })).toBeDefined()
  await ui.input({ key: 'time', text: '14:30' })
  expect(await ui.find({ type: 'Input' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /14:30 · one/ })).toBeDefined()

  const answered = (turnId: string) =>
    $.turn.complete({ answer: 'x', durationMs: 1, isAborted: false, turnId, reason: 'answer' })
  await answered('t1')
  await clock.settle()
  expect(sent).toEqual([])
  await ui.press({ key: 'auto' })
  await answered('t2')
  await clock.settle()
  expect(sent).toEqual(['two'])
  await answered('t3')
  await clock.settle()
  expect(sent).toEqual(['two'])

  await clock.advance(151 * MIN)
  expect(sent).toEqual(['two', 'one'])
  await ui.unmount()
})

test('of two windows only one sends a due message, the one that timed it first in line', async ($, on) => {
  const at = NOON + MIN
  const clock = mock.clock(on, { now: NOON })
  const sent: string[] = []
  on('session.id', () => ({ value: 's1' }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', (_, e) => {
    sent.push(e.text)
    return { text: e.text }
  })
  // Another window takes the message between this one's read and its write.
  let isTaken = false
  on('store.get', (_, e) => {
    const value = e.key === 'queue:/p' ? (isTaken ? [] : [{ id: 'theirs', text: 'theirs', at, by: 'other' }]) : undefined
    return e.isVersioned ? { value, version: isTaken ? 2 : 1 } : { value }
  })
  on('store.set', () => {
    isTaken = true
    return { value: { isSet: false, version: 2 } }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await clock.advance(MIN + 6_000)
  expect(isTaken).toBe(false)
  await clock.advance(10_000)
  expect(isTaken).toBe(true)
  expect(sent).toEqual([])
})

test('a refused timed message is kept without its time, not retried', async ($, on) => {
  mock.store(on)
  const clock = mock.clock(on, { now: NOON })
  let tries = 0
  on('session.id', () => ({ value: 's1' }))
  on('ui.toast', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'queue' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('prompt.submit', () => {
    tries++
    return { drop: 'no' }
  })

  await $.session.start({ cwd: '/p', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'queue', args: 'in 1m refused', ...typed })
  await clock.advance(3 * MIN)
  expect(tries).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /▸ refused/ })).toBeDefined()
  await ui.unmount()
})

for (const isOn of [true, false]) {
  test(`the pane switches the settings that are ${isOn ? 'on' : 'off'}`, { options: { captureWaitSubmit: isOn, showBand: isOn } }, async ($, on) => {
    mock.store(on)
    mock.clock(on)
    const set: unknown[] = []
    on('config.set', (_, e) => {
      set.push([e.key, e.value])
      return { value: e.value }
    })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'capture' })
    await ui.press({ key: 'band' })
    expect(set).toEqual([['message-queue.captureWaitSubmit', !isOn], ['message-queue.showBand', !isOn]])
    await ui.unmount()
  })
}
