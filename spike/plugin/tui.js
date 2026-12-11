// Check 2: can a TUI plugin read what someone is typing in the prompt, and where the caret is?
// Logs one JSON line per change to $TOGETHER_SPIKE_LOG. Reads an undocumented renderer field.
import { appendFileSync } from "node:fs"
import { Plugin } from "@opencode/plugin/tui"

export default Plugin.define({
  id: "together",
  setup(ctx) {
    const log = process.env.TOGETHER_SPIKE_LOG
    if (!log) return
    appendFileSync(log, JSON.stringify({ loaded: true, at: Date.now() }) + "\n")
    let last = ""
    const timer = setInterval(() => {
      const editor = ctx.renderer.currentFocusedEditor
      const seen = editor
        ? { type: editor.constructor?.name, text: editor.plainText, cursorOffset: editor.cursorOffset, logicalCursor: editor.logicalCursor }
        : { type: null }
      const line = JSON.stringify(seen)
      if (line !== last) appendFileSync(log, JSON.stringify({ ...seen, at: Date.now() }) + "\n")
      last = line
    }, 250)
    return () => clearInterval(timer)
  },
})
