require("../src/desktop.cjs")
const Y = require("../vendor/yjs/yjs.cjs")

const doc = new Y.Doc()
const bytes = Uint8Array.from(atob(process.argv[2]), (c) => c.charCodeAt(0))
Y.applyUpdate(doc, bytes)
process.stdout.write(doc.getText("text").toString())
doc.destroy()
