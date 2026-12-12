export class Doc {
  getText(name?: string): {
    insert(index: number, text: string): void
    toString(): string
  }
  destroy(): void
}

export function applyUpdate(doc: Doc, update: Uint8Array): void
export function encodeStateAsUpdate(doc: Doc): Uint8Array
