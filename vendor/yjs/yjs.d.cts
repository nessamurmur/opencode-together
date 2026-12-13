export class Doc {
  readonly store: { pendingStructs: unknown; pendingDs: unknown }
  readonly share: Map<string, unknown>
  getText(name?: string): {
    readonly length: number
    delete(index: number, length: number): void
    insert(index: number, text: string): void
    observe(
      listener: (event: { delta: ({ retain: number } | { insert: string } | { delete: number })[] }) => void,
    ): void
    toString(): string
  }
  destroy(): void
}

export function applyUpdate(doc: Doc, update: Uint8Array): void
export function encodeStateAsUpdate(doc: Doc): Uint8Array
