// Where typed text goes while a session is in a room: the main prompt goes to the coding agent, the chat input to
// the people in the room. Pure: the prompt guard and the chat panel render whatever comes out.
import type { Member } from "../rpc.ts"

/** Which input has the keyboard: the agent prompt, the room chat input, or neither (a dialog, another tab). */
export type Focus = "agent" | "room" | "elsewhere"

export const AGENT_LABEL = "Message the agent"
export const ROOM_LABEL = "Message the room"

/** The line above the agent prompt and the hint under the room chat input. Only the focused one names Enter. */
export function labels(focus: Focus) {
  return {
    agent: focus === "agent" ? `${AGENT_LABEL} · Enter sends to the agent, not the room` : AGENT_LABEL,
    room:
      focus === "room" ? "Enter sends to the room · Shift+Enter new line · Esc to prompt" : "Ctrl+Alt+M to write here",
  }
}

/** Where a focused node sits: inside the session pane is the agent prompt, inside the side panel is the room. */
export function focusOf(node: { readonly id: string; readonly parent: unknown } | null | undefined): Focus {
  for (let at = node; at; at = at.parent as typeof node) {
    if (at.id === "session-pane") return "agent"
    if (at.id === "session-panel") return "room"
  }
  return "elsewhere"
}

/**
 * The roommate an agent prompt opens with, as in "Devon, you're back" or "Devon: next we…". The name must match as
 * written, or in any case when a comma, colon or exclamation mark follows it, so "will this build?" is not for Will.
 * The longest name wins, and your own name never counts.
 */
export function addressee(text: string, members: readonly Member[], me: string): string | undefined {
  const start = text.trimStart()
  const names = members
    .filter((member) => member.memberID !== me)
    .map((member) => member.name)
    .sort((a, b) => b.length - a.length)
  return names.find((name) => {
    const head = start.slice(0, name.length)
    const next = start.slice(name.length, name.length + 1)
    if (head.toLowerCase() !== name.toLowerCase() || /[\p{L}\p{N}]/u.test(next)) return false
    return head === name || /[,:!]/.test(next)
  })
}

export const nameWarning = (name: string) =>
  `This starts with ${name}'s name, but Enter sends it to the agent. Room chat: Ctrl+Alt+M or /chat`
