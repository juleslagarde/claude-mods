/** One message waiting in the queue. */
export type Item = {
  id: string
  text: string
  /** When to send it, in milliseconds since the epoch; absent, no time is set. */
  at?: number
  /** The session that set the time, the first in line to send it. */
  by?: string
}

declare module 'claude-code' {
  interface PluginState {
    'message-queue': {
      items: Shaped<Item[]>
      /** The id of the item the pane's actions apply to. */
      selected: string
      /** The id of the item whose text is in the prompt box being edited, or ''. */
      editing: string
      /** The id of the item whose time is being typed in the pane, or ''. */
      timing: string
      /** Whether auto-send is on for this project folder. */
      auto: boolean
    }
  }
}
