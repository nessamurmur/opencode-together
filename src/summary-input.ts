import type { Summary, SummaryOp, TextDiff } from "./rpc.ts"
import { applyRanges, diff, residual, transform } from "./summary-edits.ts"

type Selection = Pick<TextDiff, "start" | "remove">

// The post-input caret distinguishes e.g. deleting the first or second identical emoji.
// Compositions and autocorrect can change more than the selection. Verify the range first.
export function inputRange(before: string, after: string, caret?: number, selection?: Selection) {
  const delta = after.length - before.length
  const candidates = []
  if (selection) candidates.push(selection)
  if (caret !== undefined) candidates.push({ start: caret - Math.max(delta, 0), remove: Math.max(-delta, 0) })
  for (const { start, remove } of candidates) {
    if (start < 0 || remove < 0 || remove + delta < 0) continue
    const insert = after.slice(start, start + remove + delta)
    const edit = { start, remove, insert }
    if (insert.isWellFormed() && applyRanges(before, [edit]) === after) return edit
  }
  return diff(before, after)
}

function words(text: string) {
  const found = new Map<string, number>()
  for (const { 0: word, index } of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) found.set(word, found.has(word) ? -1 : index)
  return found
}

// Snapshots can span more than one edit. Match whole words in order so "send"
// cannot win over "it" just because the new text contains "resend".
export function snapshotEdits(before: string, after: string) {
  if (before === after) return []
  const edits: TextDiff[] = []
  let left = 0
  let right = 0
  function gap(a: number, b: number) {
    const edit = diff(before.slice(left, a), after.slice(right, b))
    const start = left + edit.start
    const middle = before.slice(start, start + edit.remove)
    const inside = middle && edit.insert.indexOf(middle)
    if (inside && inside > 0 && edit.insert.lastIndexOf(middle) === inside) {
      edits.push({ start, remove: 0, insert: edit.insert.slice(0, inside) })
      const suffix = edit.insert.slice(inside + middle.length)
      if (suffix) edits.push({ start: start + middle.length, remove: 0, insert: suffix })
    } else if (edit.remove || edit.insert) edits.push({ ...edit, start })
  }
  const target = words(after)
  for (const [word, from] of words(before)) {
    const to = target.get(word)
    if (from < left || to === undefined || to < right) continue
    gap(from, to)
    left = from + word.length
    right = to + word.length
  }
  gap(before.length, after.length)
  return edits
}

export function moveThrough(edits: TextDiff[], offset: number, right = false) {
  let shift = 0
  for (const { start, remove, insert } of edits) {
    if (offset < start || (offset === start && !right)) break
    if (offset < start + remove) return start + shift + insert.length
    shift += insert.length - remove
  }
  return offset + shift
}

export function moveCursor(before: string, after: string, offset: number) {
  return moveThrough(snapshotEdits(before, after), offset)
}

// The v1 server inserts at the end of a replacement. Give the shared OT
// transform separate endpoints so it leaves intervening peer text intact.
function endpoints(edits: TextDiff[]) {
  return edits.flatMap(({ start, remove, insert }) =>
    remove && insert
      ? [
          { start, remove, insert: "" },
          { start: start + remove, remove: 0, insert },
        ]
      : [{ start, remove, insert }],
  )
}

export function rebaseEdits(before: string, after: string, batches: TextDiff[][], peer = snapshotEdits(before, after)) {
  let remote = endpoints(peer)
  let text = after
  const local = []
  for (const batch of batches) {
    const changes = endpoints(batch)
    const merged = transform(changes, remote, true)
    remote = transform(remote, changes, false)
    const edits = residual(text.length, [merged])
    local.push(edits)
    const next = applyRanges(text, edits)
    if (next === undefined) throw new Error("Invalid summary edit")
    text = next
  }
  const length = text.length - remote.reduce((total, r) => total + r.insert.length - r.remove, 0)
  const applied = residual(length, [remote])
  return { text, local, move: (offset: number, right?: boolean) => moveThrough(applied, offset, right) }
}

// Only use an event chain when it connects the two versions and reproduces
// the authoritative snapshot. Versions are opaque, and events can arrive late.
export function peerEdits(before: Summary, after: Summary, ops: Map<string, SummaryOp>) {
  let at = after.version
  const changes: TextDiff[][] = []
  while (at !== before.version) {
    const op = ops.get(at)
    if (!op || changes.length >= ops.size) return
    changes.unshift(op.ranges)
    at = op.previousVersion
  }
  let text = before.text
  for (const ranges of changes) {
    const next = applyRanges(text, ranges)
    if (next === undefined) return
    text = next
  }
  if (text !== after.text) return
  const edits = residual(before.text.length, changes)
  // A single rewrite can still contain the word at the caret.
  if (edits.length === 1 && edits[0].remove && edits[0].insert && edits[0].remove >= before.text.length - 1)
    return snapshotEdits(before.text, after.text)
  return edits
}

// Keep independent pastes on their original gaps even if a peer deleted
// both neighbours. A paste in an earlier insertion must follow its reply.
export function originalPastes(queue: TextDiff[][]) {
  const pastes: TextDiff[] = []
  for (const batch of queue) {
    if (batch.length !== 1 || batch[0].remove) break
    const paste = { ...batch[0] }
    for (let i = pastes.length - 1; i >= 0; i--) {
      const { start, insert } = queue[i][0]
      if (paste.start < start) continue
      if (paste.start <= start + insert.length) return pastes
      paste.start -= insert.length
    }
    pastes.push(paste)
  }
  return pastes
}

// When a paste is acknowledged on a newer base, the typed run is common
// to both texts. Match the two sides separately, including when the paste
// has no word boundaries or a peer inserted the same string.
export function aroundPaste(target: string, after: string, paste: TextDiff, previous: string, op?: SummaryOp) {
  const { start, insert } = paste
  const actual = op?.ranges[0] ?? diff(previous, after)
  if (actual.remove || actual.insert !== insert || applyRanges(previous, [actual]) !== after) return
  const left = diff(target.slice(0, start), after.slice(0, actual.start))
  const end = start + insert.length
  const right = diff(target.slice(end), after.slice(actual.start + insert.length))
  return [left, { ...right, start: end + right.start }].filter((edit) => edit.remove || edit.insert)
}
