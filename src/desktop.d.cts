import type { ChatEvent, ChatMessage, Joined, Member, PresenceEvent, Snapshot } from "./rpc.ts"

export type RoomState = {
  readonly status: "connecting" | "joined" | "offline"
  /** The host answered "RPC is unavailable" through every retry: it probably has no room installed. */
  readonly unavailable: boolean
  readonly members: readonly Member[]
  readonly messages: readonly ChatMessage[]
}

export type RoomRpc = {
  join(input: { room: string; name?: string }, location: unknown): Promise<Joined>
  leave(input: { room: string; memberID: string; secret: string }, location: unknown): Promise<unknown>
  beat(input: { room: string; memberID: string; secret: string }, location: unknown): Promise<unknown>
  say(
    input: { room: string; memberID: string; secret: string; text: string },
    location: unknown,
  ): Promise<{ message: ChatMessage }>
  snapshot(input: { room: string }, location: unknown): Promise<Snapshot>
  events: { on(name: "presence" | "chat", handler: (event: { data: PresenceEvent | ChatEvent }) => void): () => void }
}

export type Room = {
  readonly me: string | undefined
  readonly state: RoomState
  subscribe(listener: (state: RoomState) => void): () => void
  start(): void
  refresh(): Promise<void>
  say(text: string): Promise<void>
  stop(): Promise<void>
}

export function createRoom(options: {
  rpc: RoomRpc
  room: string
  location: unknown
  name?: string
  beatMs?: number
  retry?: <T>(call: () => Promise<T>) => Promise<T>
}): Room

export function retryUnavailable<T>(
  call: () => Promise<T>,
  options?: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<T>

export function mergeMessages(current: readonly ChatMessage[], incoming: readonly ChatMessage[]): ChatMessage[]

export const MAX_MESSAGES: number

export function submitDraft(
  field: { value: string },
  say: (text: string) => Promise<void>,
  saved?: { key: string; drafts: { update(mutate: (values: Record<string, string>) => void): void } },
): Promise<unknown>

export function problemText(error: unknown): string

type Layout = { session: number; chat: number; divider: number }
export function desktopLayout(width: number, preferred?: number): Layout
export function roster(members: readonly Member[], me: string, expanded?: boolean): { people: Member[]; more: number }
export function unread(count: number, mine: boolean, visibleAtBottom: boolean): number

export { bindSummary, decodeSummary, followSummary, transformSummary } from "./summary-ot.ts"
