// What one terminal UI knows about the room of the session it has open, and the only way that changes.
// Pure: no Solid, no I/O, no clock. The seat driver feeds it steps and renders whatever comes out.
import { PALETTE } from "../palette.ts"
import type { ChatEvent, ChatMessage, Joined, Member, PresenceEvent, RoomKey, Snapshot } from "../rpc.ts"

export type View =
  | { readonly status: "idle" }
  | { readonly status: "connecting"; readonly room: RoomKey }
  | { readonly status: "failed"; readonly room: RoomKey; readonly reason: string }
  | {
      readonly status: "joined"
      readonly room: RoomKey
      readonly me: string
      readonly members: readonly Member[]
      readonly messages: readonly ChatMessage[]
    }

export type Step =
  | { readonly type: "idle" }
  | { readonly type: "connecting"; readonly room: RoomKey }
  | { readonly type: "failed"; readonly reason: string }
  | { readonly type: "joined"; readonly joined: Joined }
  | { readonly type: "snapshot"; readonly snapshot: Snapshot }
  | { readonly type: "presence"; readonly event: PresenceEvent }
  | { readonly type: "chat"; readonly event: ChatEvent }

type JoinedView = Extract<View, { readonly status: "joined" }>

const MAX_MESSAGES = 500

export function step(view: View, next: Step): View {
  switch (next.type) {
    case "idle":
      return view.status === "idle" ? view : { status: "idle" }
    case "connecting":
      return { status: "connecting", room: next.room }
    case "failed":
      return view.status === "idle" ? view : { status: "failed", room: view.room, reason: next.reason }
    case "joined":
      return view.status === "idle" || view.room !== next.joined.room
        ? view
        : {
            status: "joined",
            room: next.joined.room,
            me: next.joined.memberID,
            members: next.joined.members,
            messages: merge([], next.joined.messages),
          }
    case "snapshot":
      return inRoom(view, next.snapshot.room)
        ? { ...view, members: next.snapshot.members, messages: merge(view.messages, next.snapshot.messages) }
        : view
    case "presence":
      return inRoom(view, next.event.room) ? { ...view, members: next.event.members } : view
    case "chat":
      return inRoom(view, next.event.room) ? { ...view, messages: merge(view.messages, [next.event.message]) } : view
  }
}

export function terminalLayout(width: number, preferred = 34) {
  if (width < 108) return { session: 0, chat: width, divider: 0 }
  const chat = Math.max(24, Math.min(preferred, width - 51))
  return { session: width - chat - 1, chat, divider: 1 }
}

const words = ["fox", "turtle", "owl", "octopus", "cactus", "rocket", "bee", "mushroom"]
const paletteWord = new Map(PALETTE.map(({ icon }, i) => [icon, words[i]]))
const plainLabel = (member: Member) => `[${member.initial}] ${member.name}`

export function senderLabels(members: readonly Member[], me: string) {
  const self = members.find((member) => member.memberID === me)
  const own = self && `${plainLabel(self)} (you)`
  // Reserve literal names such as "Sam 2" before assigning suffixes in join order.
  const taken = new Set(members.map(plainLabel))
  const labels = new Map<string, string>()
  for (const group of Map.groupBy(members, (member) => member.name).values()) {
    for (const [i, member] of group.entries()) {
      const base = plainLabel(member)
      if (group.length === 1 && base !== own) continue
      let label = group.length > 1 ? `${base} (${paletteWord.get(member.icon)})` : base
      let n = i + 1
      while (taken.has(label)) label = `${base} ${n++}`
      taken.add(label)
      labels.set(member.memberID, label)
    }
  }
  return (member: Member, context: "roster" | "message" = "roster") => {
    if (member.memberID === me && own) return context === "message" ? `[${member.initial}] You` : own
    return labels.get(member.memberID) ?? plainLabel(member)
  }
}

export function roster(members: readonly Member[], me: string, expanded = false) {
  const people = [...members].sort((a, b) => Number(b.memberID === me) - Number(a.memberID === me))
  return expanded ? { people, more: 0 } : { people: people.slice(0, 6), more: Math.max(0, people.length - 6) }
}

export function unread(count: number, mine: boolean, visibleAtBottom: boolean) {
  return visibleAtBottom ? 0 : count + Number(!mine)
}

/** Me first, then everyone else in the order the host joined them. */
export function rosterOrder(view: View): readonly Member[] {
  return view.status === "joined" ? roster(view.members, view.me, true).people : []
}

/** Rows a chat panel spends on separators, the input and hints, whatever else it holds. */
const PANEL_FIXED_ROWS = 5

/**
 * How a chat panel `panel` rows tall shares its rows between the roster (heading included) and the messages, for a
 * room of `people`. The roster keeps its full height until it would take more than 40% of the panel or leave no row
 * for messages; then it scrolls, and always keeps the heading and me, who are listed first. A panel under 8 rows is
 * too short to keep all three, and the roster wins.
 */
export function chatLayout(panel: number, people: number): { readonly roster: number; readonly messages: number } {
  const share = Math.min(Math.floor(panel * 0.4), panel - PANEL_FIXED_ROWS - 1)
  const roster = Math.min(1 + Math.max(1, people), Math.max(2, share))
  return { roster, messages: Math.max(1, panel - PANEL_FIXED_ROWS - roster) }
}

/** Undefined lets the host name us: it owns "Guest N" and every other naming rule. */
export function pickName(env: string | undefined, chosen: string | undefined): string | undefined {
  return visible(chosen) ?? visible(env)
}

const visible = (value: string | undefined) => {
  const name = value?.trim()
  return name ? name : undefined
}

const inRoom = (view: View, room: RoomKey): view is JoinedView => view.status === "joined" && view.room === room

function merge(current: readonly ChatMessage[], incoming: readonly ChatMessage[]): readonly ChatMessage[] {
  const byID = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) byID.set(message.id, message)
  // The host stores chat keyed by time then id, so ordering both ways puts every client in the same order.
  return [...byID.values()].sort((a, b) => a.at - b.at || order(a.id, b.id)).slice(-MAX_MESSAGES)
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
