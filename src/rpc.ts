// The room's RPC contract, shared by the server part and every client.
//
// A room is one OpenCode session, keyed by its session ID. Every input and every event
// carries `room`, because every `/api/event` stream receives events from every room.
// Call each method with the session's own location (`session.location`), not the
// client's working directory.
import { Rpc } from "@opencode/plugin"
import type { Checkpoint, RoomRecord } from "./summary-storage.ts"

export type RoomKey = string

export type DraftRequest = { draftID: string; expectedVersion?: string }

export type SummaryKey = { protocol: "v2"; draftID: string; memberID: string; seq: number }

export function summaryRequestID(draftID: string, memberID: string, seq: number): string {
  if (typeof draftID !== "string" || !draftID || typeof memberID !== "string" || !memberID)
    throw new Error("Invalid summary identity")
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("Invalid summary sequence")
  return JSON.stringify(["v2", draftID, memberID, seq])
}

export function decodeSummaryRequestID(id: string): { draftID: string; memberID: string; seq: number } | undefined {
  try {
    const tuple: unknown = JSON.parse(id)
    if (!Array.isArray(tuple)) return
    const [, draftID, memberID, seq] = tuple
    if (summaryRequestID(draftID, memberID, seq) === id) return { draftID, memberID, seq }
  } catch {
    return undefined
  }
}

export type TextDiff = { start: number; remove: number; insert: string }

export type DraftChange = {
  version: string
  diff: TextDiff | TextDiff[]
  seq?: number
  requestID?: string
  expectedVersion?: string
}

// Compare whole code points, then count UTF-16 units for Y.Text.
export function diff(before: string, after: string): TextDiff {
  const a = [...before]
  const b = [...after]
  let left = 0
  while (left < a.length && a[left] === b[left]) left++
  let right = 0
  while (right < Math.min(a.length, b.length) - left && a.at(-1 - right) === b.at(-1 - right)) right++
  return {
    start: a.slice(0, left).join("").length,
    remove: a.slice(left, a.length - right).join("").length,
    insert: b.slice(left, b.length - right).join(""),
  }
}

/** One palette entry's colour, for dark and for light backgrounds. */
export type Colour = {
  readonly dark: string
  readonly light: string
}

/** What a client shows for a person: never colour alone. */
export type Member = {
  readonly memberID: string
  readonly name: string
  readonly initial: string
  readonly icon: string
  readonly colour: Colour
}

export type ChatMessage = {
  readonly id: string
  readonly at: number
  readonly from: Member
  readonly text: string
}

export type Summary = {
  readonly logged?: true
  readonly editors: readonly Member[]
  readonly draftID: string
  readonly version: string
  readonly text: string
  readonly update: string
  readonly sentBy?: Member
  readonly sendUncertain?: true
}

export type SummaryCursor = Pick<Checkpoint, "streamID" | "offset" | "order" | "draftID" | "version" | "count"> & {
  sendStatus: NonNullable<Checkpoint["send"]>["status"] | null
}

export type SummaryRead = {
  protocol: "v2"
  room: RoomKey
  lifetime: string
  members: Member[]
  summary: Summary | null
  cursor: SummaryCursor
  floor: SummaryCursor
}

export type SummaryReplay = SummaryRead &
  (
    | { kind: "replay"; records: RoomRecord[] }
    | { kind: "snapshot"; reason: "expired" | "future" | "foreign_stream" | "mismatch" | "empty" }
  )

export type SummaryAck = Summary & {
  readonly memberID: string
  readonly seq: number
  readonly requestID?: string
  readonly replayed: boolean
  readonly committedVersion: number | null
}

export type SummaryOp = {
  readonly writer: Member
  readonly seq?: number
  readonly requestID?: string
  readonly previousVersion: string
  readonly version: string
  readonly ranges: TextDiff[]
}

export type Cursor = { lifetime: string; order: number }
export type SummaryEvent = Cursor & { readonly room: RoomKey; readonly summary: Summary; readonly op?: SummaryOp }

export type SummaryCatchUp = Omit<PresenceEvent, "room"> &
  (
    | { readonly summary: Summary }
    | (Pick<Summary, "draftID" | "version" | "editors"> & { readonly ops: readonly SummaryOp[] })
  )

export type Snapshot = PresenceEvent & {
  readonly summary?: Summary
  /** Oldest first. */
  readonly messages: readonly ChatMessage[]
}

export type Joined = Snapshot & {
  readonly memberID: string
  readonly secret: string
}

export type PresenceEvent = Cursor & {
  readonly room: RoomKey
  readonly members: readonly Member[]
}

export type ChatEvent = {
  readonly room: RoomKey
  readonly message: ChatMessage
}

const object = { type: "object" } as const
const string = { type: "string" } as const
// No `pattern`: OpenCode refuses JSON Schema patterns in RPC schemas and fails every call with rpc.invalid_input.
const room = { type: "string", minLength: 1, maxLength: 128 } as const
const input = <const P extends Record<string, unknown>>(properties: P) =>
  ({ type: "object", properties, required: Object.keys(properties) }) as const
const seat = { room, memberID: string, secret: string } as const
const logged = { ...seat, protocol: string }
const chunk = { type: "string", maxLength: 65_536 } as const
const offset = { type: "number" } as const
const draft = { ...seat, draftID: string }
const conditionalDraft = { ...draft, protocol: string, expectedVersion: string }
const range = input({ start: offset, remove: offset, insert: chunk })
const change = { version: string, diff: range }
const draftChange = {
  version: string,
  diff: { anyOf: [range, { type: "array", items: range }] },
  expectedVersion: string,
  seq: { type: "number" },
  requestID: { type: "string", minLength: 1, maxLength: 128 },
}
// Let the handler return version_mismatch even when an old client also sends a malformed diff.
const legacy = { required: ["update"] } as const
// A Standard Schema rather than JSON Schema so that `error(name, message)` needs no data argument.
const noData = {
  "~standard": {
    version: 1,
    vendor: "opencode-together",
    validate: (value: unknown) => (value === undefined ? { value } : { issues: [{ message: "Expected no data" }] }),
    types: { input: undefined, output: undefined },
  },
} as const
const notMember = { not_member: noData } as const
const draftErrors = { ...notMember, draft_sent: noData }
const editErrors = { invalid_update: noData, version_mismatch: noData }

const lookupErrors = { ...notMember, invalid_update: noData, request_id_conflict: noData }

export const Together = Rpc.define({
  id: "together",
  methods: {
    ...(await import("./bots/rpc.ts")).botMethods,
    join: {
      input: { type: "object", properties: { room, name: string, protocol: string }, required: ["room"] },
      output: object,
    },
    leave: { input: input(seat), output: object },
    beat: { input: input(seat), output: object, errors: notMember },
    say: { input: input({ ...seat, text: string }), output: object, errors: { ...notMember, invalid_text: noData } },
    updateText: {
      input: { ...input(seat), anyOf: [legacy, input(change)] },
      output: object,
      errors: { ...notMember, ...editErrors },
    },
    open: {
      input: { ...input(seat), properties: logged },
      output: object,
      errors: { ...notMember, send_uncertain: noData },
    },
    catchUp: {
      input: {
        ...input(seat),
        anyOf: [input({ ...draft, version: string }), input({ protocol: string, after: object })],
      },
      output: object,
      errors: draftErrors,
    },
    outcome: {
      input: input({ ...logged, key: { anyOf: [string, object] } }),
      output: object,
      errors: lookupErrors,
    },
    resolve: { input: input({ ...logged, request: object }), output: object, errors: lookupErrors },
    update: {
      input: {
        ...input(draft),
        properties: { ...draft, protocol: string },
        anyOf: [legacy, { properties: draftChange, required: Object.keys(change) }],
      },
      output: object,
      errors: {
        ...draftErrors,
        ...editErrors,
        request_id_conflict: noData,
        request_expired: noData,
        stale_base: noData,
      },
    },
    send: {
      input: { type: "object", properties: conditionalDraft, required: Object.keys(draft) },
      output: object,
      errors: { ...draftErrors, empty_draft: noData, send_disabled: noData },
    },
    snapshot: { input: { type: "object", properties: logged, required: ["room"] }, output: object, errors: notMember },
  },
  events: {
    presence: { schema: object },
    chat: { schema: object },
    summary: { schema: object },
  },
})
