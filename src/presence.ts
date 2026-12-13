import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { PALETTE } from "./palette.ts"
import type { Cursor, Member, RoomKey } from "./rpc.ts"

export const BEAT_MS = 5_000
export const EXPIRY_MS = 15_000
export const MAX_NAME = 24

export type Seat = {
  readonly member: Member
  readonly secret: string
  readonly slot: number
  lastSeen: number
}

type Seats = Map<string, Seat> & { cursor?: Cursor }
export type Presence = Map<RoomKey, Seats>

export function cursor(seats: Seats = new Map(), advance = false) {
  seats.cursor ??= { lifetime: randomUUID(), order: 0 }
  if (advance) seats.cursor.order++
  return { ...seats.cursor }
}

export type Credentials = {
  readonly room: RoomKey
  readonly memberID: string
  readonly secret: string
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences start with ESC
const ANSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g
const UNSAFE = /[\p{Cc}\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function sanitizeName(raw: string | undefined, slot: number): string {
  const clean = (raw ?? "").replace(ANSI_SEQUENCE, "").replace(UNSAFE, "").replace(/\s+/gu, " ").trim()
  return [...clean].slice(0, MAX_NAME).join("").trim() || `Guest ${slot + 1}`
}

export function join(presence: Presence, room: RoomKey, rawName: string | undefined, now: number): Seat {
  let seats = presence.get(room)
  if (seats) prune(seats, now)
  // The seat map keys both live document caches, even before the next sweep.
  if (!seats?.size) {
    seats = new Map<string, Seat>()
    presence.set(room, seats)
  }
  const taken = new Set([...seats.values()].map((seat) => seat.slot))
  // Past the palette size a slot wraps onto an entry another slot holds, so prefer a slot whose entry is free.
  const used = new Set([...taken].map((slot) => slot % PALETTE.length))
  const roomy = used.size < PALETTE.length
  let slot = 0
  while (taken.has(slot) || (roomy && used.has(slot % PALETTE.length))) slot++
  const name = sanitizeName(rawName, slot)
  const [first] = graphemes.segment(name)
  const seat: Seat = {
    member: { memberID: randomUUID(), name, initial: first.segment.toUpperCase(), ...PALETTE[slot % PALETTE.length] },
    secret: randomBytes(32).toString("hex"),
    slot,
    lastSeen: now,
  }
  seats.set(seat.member.memberID, seat)
  return seat
}

export function authenticate(
  presence: Presence,
  { room, memberID, secret }: Credentials,
  now: number,
): Seat | undefined {
  const seat = presence.get(room)?.get(memberID)
  return seat && !gone(seat, now) && sameSecret(seat.secret, secret) ? seat : undefined
}

export function beat(presence: Presence, credentials: Credentials, now: number): boolean {
  const seat = authenticate(presence, credentials, now)
  if (seat) seat.lastSeen = now
  return seat !== undefined
}

export function leave(presence: Presence, { room, memberID, secret }: Credentials): boolean {
  const seats = presence.get(room)
  const seat = seats?.get(memberID)
  if (!seats || !seat || !sameSecret(seat.secret, secret)) return false
  seats.delete(memberID)
  if (seats.size === 0) presence.delete(room)
  return true
}

export function expire(presence: Presence, now: number) {
  const changed: [RoomKey, Seats][] = []
  for (const [room, seats] of presence) {
    if (prune(seats, now)) changed.push([room, seats])
    if (seats.size === 0) presence.delete(room)
  }
  return changed
}

export function roster(presence: Presence, room: RoomKey, now: number): Member[] {
  return [...(presence.get(room)?.values() ?? [])].filter((seat) => !gone(seat, now)).map((seat) => seat.member)
}

const gone = (seat: Seat, now: number) => now - seat.lastSeen >= EXPIRY_MS

function prune(seats: Map<string, Seat>, now: number): boolean {
  const before = seats.size
  for (const [memberID, seat] of seats) if (gone(seat, now)) seats.delete(memberID)
  return seats.size !== before
}

function sameSecret(expected: string, given: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}
