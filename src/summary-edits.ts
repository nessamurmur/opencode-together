import type { TextDiff } from "./rpc.ts"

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

export function applyRanges(text: string, edits: readonly TextDiff[]) {
  let end = 0
  let result = ""
  for (const { start, remove, insert } of edits) {
    if (start + remove > text.length) return
    if ((text.codePointAt(start - 1) ?? 0) > 0xffff || (text.codePointAt(start + remove - 1) ?? 0) > 0xffff) return
    result += text.slice(end, start) + insert
    end = start + remove
  }
  return result + text.slice(end)
}

export function transform(edits: readonly TextDiff[], over: readonly TextDiff[], afterTies: boolean) {
  const result: TextDiff[] = []
  let index = 0
  let shift = 0
  let removedThrough = 0

  // Positions arrive in order. All positions inside a deletion map to the same point.
  function project(position: number, includeTies: boolean) {
    while (index < over.length) {
      const { start, remove, insert } = over[index]
      if (start > position || (start === position && !includeTies)) break
      shift += insert.length - remove
      removedThrough = start + remove
      index++
    }
    return Math.max(position, removedThrough) + shift
  }

  for (const { start, remove, insert } of edits) {
    if (insert) result.push({ start: project(start, afterTies), remove: 0, insert })
    // Delete only original text, stopping before and resuming after each concurrent insertion.
    const end = start + remove
    let position = start
    while (position < end) {
      const from = project(position, true)
      position = Math.min(end, over[index]?.start ?? end)
      const to = project(position, false)
      if (to > from) result.push({ start: from, remove: to - from, insert: "" })
    }
  }
  return result
}

// Keep original spans distinct from inserted text, even when a replacement looks identical.
export function residual(length: number, batches: TextDiff[][]) {
  type Piece = string | { start: number; length: number }
  let pieces: Piece[] = [{ start: 0, length }]
  for (const batch of batches) {
    const next: Piece[] = []
    let index = 0
    let base = 0
    let position = 0
    const advance = (end: number, keep: boolean) => {
      while (position < end && index < pieces.length) {
        const piece = pieces[index]
        const from = position - base
        const to = Math.min(piece.length, end - base)
        if (keep)
          next.push(
            typeof piece === "string" ? piece.slice(from, to) : { start: piece.start + from, length: to - from },
          )
        position = base + to
        if (to === piece.length) {
          base = position
          index++
        }
      }
    }
    for (const { start, remove, insert } of batch) {
      advance(start, true)
      advance(start + remove, false)
      const last = next.at(-1)
      if (typeof last === "string") next[next.length - 1] = last + insert
      else if (insert) next.push(insert)
    }
    advance(Infinity, true)
    pieces = next
  }
  const edits: TextDiff[] = []
  let start = 0
  let insert = ""
  for (const piece of [...pieces, { start: length, length: 0 }]) {
    if (typeof piece === "string") {
      insert += piece
      continue
    }
    if (insert || piece.start > start) edits.push({ start, remove: piece.start - start, insert })
    start = piece.start + piece.length
    insert = ""
  }
  return edits
}

export function splitBatches(edits: TextDiff[], limit = 65_536) {
  const batches: TextDiff[][] = [[]]
  let batch = batches[0]
  let remaining = limit
  let shift = 0
  let delta = 0
  for (const edit of edits) {
    const points = [...edit.insert]
    let remove = edit.remove
    let offset = 0
    do {
      if (!remaining) {
        shift += delta
        delta = 0
        remaining = limit
        batch = []
        batches.push(batch)
      }
      const insert = points.slice(offset, offset + remaining).join("")
      batch.push({ start: edit.start + shift + edit.remove - remove, remove, insert })
      delta += insert.length - remove
      remove = 0
      const used = Math.min(remaining, points.length - offset)
      offset += used
      remaining -= used
    } while (offset < points.length)
  }
  return batches
}
