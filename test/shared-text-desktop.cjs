require("../src/desktop.cjs")
const Y = require("../vendor/yjs/yjs.cjs")

const doc = new Y.Doc()
const bytes = Uint8Array.from(atob(process.argv[2]), (c) => c.charCodeAt(0))
Y.applyUpdate(doc, bytes)
const text = doc.getText("text")
if (process.argv[3]) text.insert(0, process.argv[3])
process.stdout.write(
  JSON.stringify({ text: text.toString(), update: btoa(String.fromCharCode(...Y.encodeStateAsUpdate(doc))) }),
)
doc.destroy()
