import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Item } from '../types'
import { formatWhen, parseWhen, splitWhen } from './when'

const PANE = 'message-queue'
const TITLE = 'Queue'

const itemsAtom = atom({ plugin: 'message-queue', key: 'items' } as const, [], { shape: 'items-1' })
const selectedAtom = atom({ plugin: 'message-queue', key: 'selected' } as const, '')
const editingAtom = atom({ plugin: 'message-queue', key: 'editing' } as const, '')
const timingAtom = atom({ plugin: 'message-queue', key: 'timing' } as const, '')
const autoAtom = atom({ plugin: 'message-queue', key: 'auto' } as const, false)

const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** One line of at most `width` cells standing for a message. */
export const preview = (text: string, width: number) => {
  const line = text.trim().replace(/\s*\n\s*/g, ' ⏎ ')
  const room = Math.max(8, width)
  return line.length > room ? `${line.slice(0, room - 1)}…` : line
}

const isItems = (v: unknown): v is Item[] =>
  Array.isArray(v) && v.every(i => i && typeof i.id === 'string' && typeof i.text === 'string')

// The queue is kept per project folder so it outlives the session. The store
// is the source of truth: several Claude Code windows (or a --resume in a new
// process) share it, so every change reads it afresh instead of writing this
// process's copy over what another one saved.
let storeKey = 'queue:'
// The auto-send switch, per project folder as well; unset, the setting decides.
let autoKey = 'auto:'
let autoDefault = false
let sessionId = ''
let ticking: { cancel: () => void } | undefined

const SYNC_MS = 2000
/** How long the other windows leave a due message to the one that timed it. */
const OTHERS_MS = 10_000
/** A message this late (nothing was open, the computer slept) waits for the person. */
const MISSED_MS = 10 * 60_000

const load = async ($: EngineInterface): Promise<Item[]> => {
  const kept = await $.store.get(storeKey)
  return isItems(kept) ? kept : []
}

const same = (a: Item[], b: Item[]) =>
  a.length === b.length && a.every((i, n) => i.id === b[n]!.id && i.text === b[n]!.text && i.at === b[n]!.at)

/** Brings this window's copy in line with the store. */
const sync = async ($: EngineInterface) => {
  const kept = await load($)
  if (!same(kept, await read($, itemsAtom))) await update($, itemsAtom, () => kept)
  const auto = await $.store.get(autoKey)
  const isAuto = typeof auto === 'boolean' ? auto : autoDefault
  if (isAuto !== (await read($, autoAtom))) await update($, autoAtom, () => isAuto)
  return kept
}

const setAuto = async ($: EngineInterface, isOn: boolean) => {
  await $.store.set(autoKey, isOn)
  await update($, autoAtom, () => isOn)
}

const change = async ($: EngineInterface, fn: (list: Item[]) => Item[]) => {
  const list = fn(await load($))
  await $.store.set(storeKey, list)
  await update($, itemsAtom, () => list)
  return list
}

const add = ($: EngineInterface, text: string, at?: number) =>
  change($, list => [...list, { id: newId(), text, ...(at === undefined ? {} : { at, by: sessionId }) }])

/** Gives an item a time, or with undefined takes it away. */
const setTime = ($: EngineInterface, id: string, at: number | undefined) =>
  change($, list => list.map(i => {
    if (i.id !== id) return i
    const { at: _at, by: _by, ...rest } = i
    return at === undefined ? rest : { ...rest, at, by: sessionId }
  }))

const openPane = ($: EngineInterface, focus: boolean) =>
  $.ui.open({ id: PANE, title: TITLE, ...(focus ? { focus: true as const } : {}) })

/** The selected item, or the first when the selection is gone. */
const current = async ($: EngineInterface) => {
  const list = await sync($)
  const id = await read($, selectedAtom)
  return list.find(i => i.id === id) ?? list[0]
}

/**
 * Takes an item out of the queue to send it. False when it is no longer there
 * as it was: another window sent, deleted or retimed it first.
 */
const claim = async ($: EngineInterface, item: Item) => {
  for (;;) {
    const held = await $.store.get(storeKey, { isVersioned: true })
    const list = isItems(held.value) ? held.value : []
    if (!list.some(i => i.id === item.id && i.at === item.at)) return false
    const rest = list.filter(i => i.id !== item.id)
    const { isSet } = await $.store.set(storeKey, rest, { ifVersion: held.version })
    if (!isSet) continue
    await update($, itemsAtom, () => rest)
    return true
  }
}

const deliver = async ($: EngineInterface, item: Item) => {
  const sent = await $.prompt.submit({ text: item.text, asUser: true })
  if (sent.drop !== undefined) {
    // Back without its time, or it would be tried again at every tick.
    await change($, list => [{ id: item.id, text: item.text }, ...list])
    $.ui.toast(`Not sent, kept in the queue: ${sent.drop}`)
  }
}

const send = async ($: EngineInterface, item: Item) => {
  if (await claim($, item)) await deliver($, item)
}

/** Sends what has come due; a message sent while Claude works waits its turn. */
const sendDue = async ($: EngineInterface) => {
  const list = await sync($)
  if (!list.some(i => i.at !== undefined)) return
  const now = await $.clock.now()
  const editing = await read($, editingAtom)
  const timing = await read($, timingAtom)
  const due = list
    .filter(i => {
      if (i.at === undefined || i.id === editing || i.id === timing) return false
      const late = now - i.at
      return late >= (i.by === sessionId ? 0 : OTHERS_MS) && late <= MISSED_MS
    })
    .sort((a, b) => a.at! - b.at!)
  // All are claimed first: a long wait on one must not make the next one late.
  const mine: Item[] = []
  for (const item of due) if (await claim($, item)) mine.push(item)
  for (const item of mine) await deliver($, item)
}

const sendSelected = async ($: EngineInterface) => {
  const item = await current($)
  if (!item) return
  if (item.id === (await read($, editingAtom))) {
    $.ui.toast('That message is being edited: press Enter in the prompt box to save it first')
    return
  }
  await send($, item)
}

const sendAll = async ($: EngineInterface) => {
  const editing = await read($, editingAtom)
  for (const item of await sync($)) if (item.id !== editing && item.at === undefined) await send($, item)
}

const editSelected = async ($: EngineInterface) => {
  const item = await current($)
  if (!item) return
  if ((await $.prompt.read()).text.trim()) {
    $.ui.toast('The prompt box already holds a draft: send or clear it first')
    return
  }
  // The item stays in the list while its text is in the box: Enter there
  // writes the new text back to it (the `prompt.submit` hook below).
  const { isFilled } = await $.prompt.fill({ text: item.text })
  if (isFilled) await update($, editingAtom, () => item.id)
}

// The engine puts a dropped prompt back in the box; once the drop has landed,
// empty the box again, unless the person has typed something else meanwhile.
const isPaneOpen = async ($: EngineInterface) => (await $.ui.panes()).some(pane => pane.id === PANE)

/** Opens the pane, or closes it when it is open; true when it ends up open. */
const togglePane = async ($: EngineInterface) => {
  if (await isPaneOpen($)) {
    await $.ui.close({ id: PANE })
    return false
  }
  await openPane($, true)
  return true
}

const clearAfterDrop = ($: EngineInterface, text: string) => {
  $.clock.after(50, async () => {
    if ((await $.prompt.read()).text.trim() === text) await $.prompt.fill({ text: '' })
  })
}

const cancelEdit = async ($: EngineInterface) => {
  const id = await read($, editingAtom)
  const item = (await read($, itemsAtom)).find(i => i.id === id)
  await update($, editingAtom, () => '')
  // Clear the box only while it still holds the text put there.
  if (item && (await $.prompt.read()).text === item.text) await $.prompt.fill({ text: '' })
}

const deleteSelected = async ($: EngineInterface) => {
  const item = await current($)
  if (item) await change($, list => list.filter(i => i.id !== item.id))
}

const move = async ($: EngineInterface, by: -1 | 1) => {
  const item = await current($)
  if (!item) return
  await update($, selectedAtom, () => item.id)
  await change($, list => {
    const from = list.findIndex(i => i.id === item.id)
    const to = from + by
    if (from < 0 || to < 0 || to >= list.length) return list
    const out = [...list]
    out.splice(from, 1)
    out.splice(to, 0, item)
    return out
  })
}

const timeSelected = async ($: EngineInterface) => {
  const item = await current($)
  if (!item) return
  await update($, timingAtom, () => item.id)
  // Once the field is drawn, move the keyboard to it.
  $.clock.after(50, () => { $.ui.focus({ requestId: PANE, key: 'time' }).catch(() => {}) })
}

const submitTime = async ($: EngineInterface, typed: string) => {
  const id = await read($, timingAtom)
  const now = await $.clock.now()
  const at = typed.trim() ? parseWhen(typed, now) : undefined
  if (typed.trim() && at === undefined) {
    $.ui.toast(`Not a time: ${preview(typed, 30)}. Try 14:30, tomorrow 9:00, +20m or +1h30`)
    return
  }
  await setTime($, id, at)
  await update($, timingAtom, () => '')
  $.ui.toast(at === undefined ? 'No time set: it waits in the queue' : `Will be sent at ${formatWhen(at, now)}`)
}

/** Writes one of the mod's own settings, the same as in /plugin; the engine then reloads the mod with it. */
const setOption = async ($: EngineInterface, field: 'captureWaitSubmit' | 'showBand', isOn: boolean) => {
  const { deny } = await $.config.set({ key: `message-queue.${field}`, value: isOn })
  if (deny !== undefined) $.ui.toast(`Setting not changed: ${deny}`)
}

const addDraft = async ($: EngineInterface) => {
  const text = (await $.prompt.read()).text.trim()
  if (!text) {
    $.ui.toast('The prompt box is empty')
    return
  }
  await add($, text)
  await $.prompt.fill({ text: '' })
}

export const register: Register = (on, options) => {
  const captureWait = options.captureWaitSubmit !== false
  const showBand = options.showBand !== false
  autoDefault = options.autoSend === true

  on('session.start', async ($, e, next) => {
    storeKey = `queue:${e.cwd}`
    autoKey = `auto:${e.cwd}`
    sessionId = await $.session.id()
    const list = await sync($)
    // Pick up what other windows of the same folder add, send or delete, and
    // send what is due; a `claude -p` run in the folder sends nothing.
    ticking?.cancel()
    ticking = $.clock.every(SYNC_MS, () => { void (e.isInteractive ? sendDue($) : sync($)) })
    if (e.isInteractive && list.some(i => i.at !== undefined)) {
      const now = await $.clock.now()
      const missed = list.filter(i => i.at !== undefined && now - i.at > MISSED_MS).length
      if (missed) $.ui.toast(`${missed} timed message${missed > 1 ? 's were' : ' was'} missed and kept: /queue to see`)
    }
    await $.command.register({
      name: 'queue',
      description: 'Queue a message for later, or open the queue',
      argumentHint: '[at 14:30 | in 20m] [message] | auto [on|off]',
      immediate: true,
    })
    return next(e)
  })

  on('command.run', { command: 'queue' }, async ($, e) => {
    const text = e.args.trim()
    if (!text) {
      // /queue alone toggles the pane.
      if (!(await togglePane($))) return { text: 'Queue closed.' }
      const n = (await sync($)).length
      return { text: n ? `${n} queued.` : 'The queue is empty. Add with /queue <message>.' }
    }
    const auto = /^auto(?:\s+(on|off))?$/i.exec(text)
    if (auto) {
      await sync($)
      const isOn = auto[1] ? auto[1].toLowerCase() === 'on' : !(await read($, autoAtom))
      await setAuto($, isOn)
      return { text: isOn ? 'Auto-send on: the next message goes each time Claude finishes.' : 'Auto-send off.' }
    }
    const now = await $.clock.now()
    const { text: message, at } = splitWhen(text, now)
    const list = await add($, message, at)
    return { text: `Queued${at === undefined ? '' : ` for ${formatWhen(at, now)}`} (${list.length} waiting).` }
  })

  on('prompt.submit', async ($, e, next) => {
    const isTyped = e.origin.kind === 'composer' && !e.command && !e.isMeta && !e.attachments?.length
    const text = e.text.trim()
    if (!isTyped || !text) return next(e)

    // Enter while editing a queued message saves it back where it was.
    const editing = await read($, editingAtom)
    if (editing) {
      await update($, editingAtom, () => '')
      const list = await sync($)
      if (list.some(i => i.id === editing)) {
        await change($, all => all.map(i => (i.id === editing ? { ...i, text } : i)))
      } else {
        await add($, text)
      }
      clearAfterDrop($, text)
      return { drop: 'Saved back to the queue, not sent.' }
    }

    if (captureWait && e.wait) {
      const list = await add($, text)
      clearAfterDrop($, text)
      return { drop: `Queued instead of sent (${list.length} waiting). /queue opens the list.` }
    }
    return next(e)
  })

  // With auto-send on, once the main loop has answered, the next message goes
  // in by itself. An interrupted, refused or failed turn sends nothing, so Esc
  // stops the run. A timed message waits for its time.
  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.reason === 'answer' && e.agentId === undefined) {
      const list = await sync($)
      if (await read($, autoAtom)) {
        const editing = await read($, editingAtom)
        const first = list.find(i => i.id !== editing && i.at === undefined)
        if (first) void send($, first)
      }
    }
    return ran
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const list = await read($, itemsAtom)
    const selectedId = await read($, selectedAtom)
    const selected = list.find(i => i.id === selectedId) ?? list[0]
    const editingId = await read($, editingAtom)
    const timingId = await read($, timingAtom)
    const isAuto = await read($, autoAtom)
    const isEditing = list.some(i => i.id === editingId)
    const timed = list.find(i => i.id === (timingId || undefined))
    const now = await $.clock.now()
    const width = e.props.bodyColumns - 6
    const onOff = (isOn: boolean) => (isOn ? 'on' : 'off')
    const optionRows = (
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>Options</Text>
        <Button key="auto" plain hotkey="o" onPress={() => setAuto($, !isAuto)}>{`auto-send in this folder: ${onOff(isAuto)}`}</Button>
        <Button key="capture" plain hotkey="x" onPress={() => setOption($, 'captureWaitSubmit', !captureWait)}>{`ctrl+x enter queues the draft: ${onOff(captureWait)}`}</Button>
        <Button key="band" plain hotkey="b" onPress={() => setOption($, 'showBand', !showBand)}>{`line above the prompt: ${onOff(showBand)}`}</Button>
      </Box>
    )

    if (!list.length) {
      return (
        <Box flexDirection="column">
          <Text dimColor>Nothing queued.</Text>
          <Text dimColor>/queue {'<message>'} adds one, /queue at 14:30 {'<message>'} times it{captureWait ? '; ctrl+x enter queues the draft' : ''}.</Text>
          <Button key="draft" plain hotkey="n" onPress={() => addDraft($)}>queue the draft</Button>
          {optionRows}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        {list.map((item, i) => {
          const isSelected = item.id === selected?.id
          const mark = item.id === editingId ? '✎ ' : isSelected ? '▸ ' : '  '
          const when = item.at === undefined
            ? ''
            : `⏰ ${now - item.at > MISSED_MS ? 'missed ' : ''}${formatWhen(item.at, now)} · `
          const label = `${mark}${when}${preview(item.text, width - when.length)}`
          return i < 9 ? (
            <Button key={`item-${item.id}`} plain hotkey={String(i + 1)} onPress={() => update($, selectedAtom, () => item.id)}>
              <Text bold={isSelected}>{label}</Text>
            </Button>
          ) : (
            <Button key={`item-${item.id}`} plain onPress={() => update($, selectedAtom, () => item.id)}>
              <Text bold={isSelected}>   {label}</Text>
            </Button>
          )
        })}
        <Text dimColor>
          {isEditing
            ? '✎ editing in the prompt box: Enter saves it back here'
            : isAuto
              ? 'auto-send is on: the next goes when Claude finishes'
              : ' '}
        </Text>
        {timed ? (
          <Box flexDirection="column">
            <Input
              key="time"
              label="send at "
              placeholder="14:30, tomorrow 9:00, +20m; empty: no time"
              value={timed.at === undefined ? '' : formatWhen(timed.at, now).replace(/^\w+ /, 'tomorrow ')}
              submitLabel="set"
              autoFocus
              onSubmit={value => { void submitTime($, value) }}
            />
            <Button key="cancel-time" plain onPress={() => update($, timingAtom, () => '')}>cancel</Button>
          </Box>
        ) : null}
        <Box flexWrap="wrap" columnGap={2}>
          <Button key="send" plain hotkey="s" onPress={() => sendSelected($)}>send</Button>
          {isEditing ? (
            <Button key="cancel-edit" plain hotkey="c" onPress={() => cancelEdit($)}>cancel edit</Button>
          ) : (
            <Button key="edit" plain hotkey="e" onPress={() => editSelected($)}>edit</Button>
          )}
          <Button key="time-it" plain hotkey="t" onPress={() => timeSelected($)}>time</Button>
          <Button key="delete" plain hotkey="d" onPress={() => deleteSelected($)}>delete</Button>
          <Button key="up" plain hotkey="k" onPress={() => move($, -1)}>up</Button>
          <Button key="down" plain hotkey="j" onPress={() => move($, 1)}>down</Button>
          <Button key="all" plain hotkey="a" onPress={() => sendAll($)}>send all</Button>
          <Button key="draft" plain hotkey="n" onPress={() => addDraft($)}>queue the draft</Button>
        </Box>
        {optionRows}
      </Box>
    )
  })

  if (showBand) {
    on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
      const list = await read($, itemsAtom)
      if (e.props.hasSurvey || !list.length) return next(e)

      const { Box, Button, Text } = $.ui.resolve(e)
      const now = await $.clock.now()
      const soonest = Math.min(...list.flatMap(i => (i.at !== undefined && i.at > now ? [i.at] : [])))
      const head = `☰ ${list.length} queued${(await read($, autoAtom)) ? ' · auto' : ''}${Number.isFinite(soonest) ? ` · ⏰ ${formatWhen(soonest, now)}` : ''}`
      const upNext = list.find(i => i.at === undefined)
      // Kept short so other mods' bands fit beside it on the same row.
      const room = Math.min(30, e.props.bodyColumns - head.length - 12)
      const below = await next(e)

      // One row that wraps: what other mods and the engine draw goes on the
      // right while there is room, else on the next line.
      return (
        <Box flexWrap="wrap" columnGap={2}>
          <Button key="open-queue" plain onPress={() => { void togglePane($) }}>
            <Text color="suggestion">{head}</Text>
            <Text dimColor>{room > 12 && upNext ? ` · next: ${preview(upNext.text, room)}` : ''}</Text>
          </Button>
          <Box flexGrow={1} justifyContent="flex-end">{below}</Box>
        </Box>
      )
    })
  }
}
