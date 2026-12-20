import { randomUUID } from "node:crypto"
import { Plugin, type StorageEntry } from "@opencode/plugin"
import type { BotGrant } from "./bots/rpc.ts"
import { chatKey, chatPrefix, parseText, retain, tooOld } from "./chat.ts"
import {
  authenticate,
  beat,
  type Credentials,
  expire,
  join,
  leave,
  type Presence,
  roster,
  type Seat,
} from "./presence.ts"
import { type ChatEvent, type ChatMessage, type Joined, type RoomKey, type Snapshot, Together } from "./rpc.ts"
import { SharedText, type TextChange } from "./shared-text.ts"
import { summaryDrafts } from "./summary-draft.ts"

// Each project directory loads its own copy of this module, and a hot reload drops module state.
// globalThis is the one place every copy in the process shares, so live presence lives there.
const PRESENCE = Symbol.for("opencode-together/presence@1")
const BOT_KEYS = Symbol.for("opencode-together/bot-keys@1")
const DRAFTS = Symbol.for("opencode-together/drafts@1")
const shared = globalThis as typeof globalThis & {
  [PRESENCE]?: Presence
  [BOT_KEYS]?: WeakMap<Seat, string>
  [DRAFTS]?: WeakMap<Map<string, Seat>, SharedText>
}
shared[PRESENCE] ??= new Map()
const presence = shared[PRESENCE]
shared[BOT_KEYS] ??= new WeakMap()
const botKeys = shared[BOT_KEYS]
shared[DRAFTS] ??= new WeakMap()
const drafts = shared[DRAFTS]

export type Options = {
  readonly summaryLog?: (room: RoomKey) => boolean
  readonly now?: () => number
  readonly sweepMs?: number
  readonly chatSweepMs?: number
  readonly maxReplies?: number
  readonly window?: number
}

export function createPlugin({
  summaryLog,
  now = Date.now,
  sweepMs = 1_000,
  chatSweepMs = 3_600_000,
  maxReplies,
  window,
}: Options = {}) {
  return Plugin.define({
    id: "together",
    async setup(ctx) {
      // Ids sort by send order, because storage keys end in the id and messages from one millisecond tie on time.
      let sent = 0
      const scanAll = async (prefix: string) => {
        const entries: StorageEntry[] = []
        let after: string | undefined
        do {
          const page = await ctx.storage.scan(after === undefined ? { prefix } : { prefix, after })
          entries.push(...page.entries)
          after = page.next
        } while (after !== undefined)
        return entries
      }

      const history = async (room: RoomKey) => {
        const stored = (await scanAll(chatPrefix(room))).map((entry) => entry.value as ChatMessage)
        const { keep, drop } = retain(stored, now())
        await Promise.all(drop.map((message) => ctx.storage.remove(chatKey(room, message))))
        return keep
      }

      const post = async (room: RoomKey, content: Pick<ChatMessage, "from" | "text">, at = now()) => {
        const message = { id: `${String(sent++).padStart(10, "0")}-${randomUUID()}`, at, ...content }
        await ctx.storage.set(chatKey(room, message), message)
        await history(room)
        await registration.events.emit("chat", { room, message } satisfies ChatEvent)
        return { message }
      }

      const upgrade = "Upgrade Together to send a version and a range edit."
      const rooms = new Set(process.env.OPENCODE_TOGETHER_SUMMARY_LOG_ROOMS?.split(",").map((id) => id.trim()))
      const summaries = summaryDrafts(
        ctx,
        presence,
        now,
        (event) => registration.events.emit("summary", event),
        summaryLog ?? ((room) => rooms.has(room)),
        maxReplies,
        window,
      )

      const snapshot = async (room: RoomKey): Promise<Snapshot> => ({
        room,
        messages: await history(room),
        ...(await summaries.snapshot(room)),
      })

      const logged = (input: unknown) => (input as { protocol?: string }).protocol === "v2"
      const snapshotLog = async (room: RoomKey) => ({
        messages: await history(room),
        ...(await summaries.snapshotLog(room)),
      })

      const announce = (room: RoomKey) => summaries.prune(room, (event) => registration.events.emit("presence", event))

      const canPrompt = ({ room, memberID, botKey }: BotGrant) => {
        const seat = presence.get(room)?.get(memberID)
        return !!seat && botKeys.get(seat) === botKey && roster(presence, room, now()).includes(seat.member)
      }

      // The host checks required keys, types and lengths against rpc.ts before a handler runs. A room key may still
      // hold any character, so chat.ts encodes it where it becomes a storage key.
      const registration = await ctx.rpc.register(Together, {
        ...(await (await import("./bots/server.ts")).setupBots(ctx, post, canPrompt)),
        join: async (input) => {
          const { room, name } = input as { room: RoomKey; name?: string }
          if (logged(input)) await summaries.activate(room)
          const seat = join(presence, room, name, now())
          const seats = presence.get(room)
          if (seats?.size === 1) drafts.delete(seats)
          await announce(room)
          const credentials = { memberID: seat.member.memberID, secret: seat.secret }
          if (logged(input)) return { ...(await snapshotLog(room)), ...credentials }
          return { ...(await snapshot(room)), ...credentials } satisfies Joined
        },
        leave: async (input) => {
          const credentials = input as Credentials
          if (leave(presence, credentials)) await announce(credentials.room)
          return {}
        },
        beat: async (input, { error }) =>
          beat(presence, input as Credentials, now()) ? {} : error("not_member", "Not in this room; join again"),
        say: async (input, { error }) => {
          const { text: raw, ...credentials } = input as Credentials & { text: string }
          const at = now()
          const seat = authenticate(presence, credentials, at)
          if (!seat) return error("not_member", "Not in this room; join again")
          const text = parseText(raw)
          if (text === undefined) return error("invalid_text", "Say 1 to 2,000 characters")
          return post(credentials.room, { from: seat.member, text }, at)
        },
        updateText: async (input, { error }) => {
          const change = input as Credentials & TextChange
          const seat = authenticate(presence, change, now())
          const seats = presence.get(change.room)
          if (!seat || !seats) return error("not_member", "Not in this room; join again")
          if ("update" in change) return error("version_mismatch", upgrade)
          const draft = drafts.get(seats) ?? new SharedText()
          drafts.set(seats, draft)
          return draft.apply(seat, change) ?? error("invalid_update", "Expected a valid range on your last version")
        },
        open: async (input, { error }) => {
          const result = await summaries.act("open", input)
          return typeof result === "string" ? error("not_member", "Not in this room; join again") : result
        },
        catchUp: async (input, { error }) => {
          const result = await summaries.act("catchUp", input)
          if (result === "not_member") return error(result, "Not in this room; join again")
          return typeof result === "string" ? error("draft_sent", "Open a draft first") : result
        },
        update: async (input, { error }) => {
          const result = await summaries.act("update", input)
          if (result === "not_member") return error(result, "Not in this room; join again")
          if (result === "draft_sent") return error(result, "Start a new draft and keep your edit")
          if (result === "version_mismatch") return error(result, upgrade)
          if (result === "request_id_conflict") return error(result, "This sequence number belongs to a different edit")
          if (result === "request_expired") return error(result, "This sequence number expired. Refresh the draft")
          if (result === "stale_base") return error(result, "Refresh the draft and rebase your edit")
          return result === "invalid_update"
            ? error(result, "Check the ranges and base version. Identified edits require a valid sequence number")
            : result
        },
        outcome: async (input, { error }) => {
          const result = await summaries.query("outcome", input)
          return typeof result === "string" ? error(result, "Check the seat and request key") : result
        },
        resolve: async (input, { error }) => {
          const result = await summaries.query("resolve", input)
          return typeof result === "string" ? error(result, "Check the seat and original request") : result
        },
        send: async (input, { error }) => {
          const result = await summaries.act("send", input)
          if (result === "not_member") return error(result, "Not in this room; join again")
          if (result === "send_disabled") return error(result, "Send is disabled for rooms with the summary log")
          if (result === "draft_sent") return error(result, "This draft was already sent")
          return typeof result === "string" ? error("empty_draft", "Write a summary before sending") : result
        },
        snapshot: async (input, { error }) => {
          const { room, memberID, secret } = input as Partial<Credentials> & { room: RoomKey }
          if (memberID !== undefined || secret !== undefined) {
            const seat = memberID && secret && authenticate(presence, { room, memberID, secret }, now())
            if (!seat) return error("not_member", "Not in this room; join again")
            const result = logged(input) ? await snapshotLog(room) : await snapshot(room)
            if (!result.members.includes(seat.member)) return error("not_member", "Not in this room; join again")
            // The bot RPC only needs permission to prompt. Keep the seat secret in the room client.
            const botKey = botKeys.get(seat) ?? randomUUID()
            botKeys.set(seat, botKey)
            return { ...result, botGrant: { room, memberID, botKey } }
          }
          return logged(input) ? snapshotLog(room) : snapshot(room)
        },
      })

      summaries.own(announce)
      const sweep = setInterval(() => {
        for (const room of expire(presence, now())) void summaries.sweep(room)
      }, sweepMs)
      // Reading a room prunes it, but a room nobody opens again still has to lose its old chat.
      const chatSweep = setInterval(async () => {
        const stale = (await scanAll("chat/")).filter((entry) => tooOld(entry.value as ChatMessage, now()))
        await Promise.all(stale.map((entry) => ctx.storage.remove(entry.key)))
      }, chatSweepMs)
      return () => {
        summaries.stop()
        clearInterval(sweep)
        clearInterval(chatSweep)
      }
    },
  })
}

export default createPlugin()
