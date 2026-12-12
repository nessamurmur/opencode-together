import * as Y from "../vendor/yjs/yjs.cjs"

export function applyTextUpdate(update: string): string | undefined {
  const bytes = Buffer.from(update, "base64")
  if (bytes.toString("base64") !== update) return undefined

  const doc = new Y.Doc()
  try {
    doc.getText("text")
    Y.applyUpdate(doc, bytes)
    return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64")
  } catch {
    return undefined
  } finally {
    doc.destroy()
  }
}
