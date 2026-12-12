import { watchDiff } from "../diff-files.ts"
import { el } from "./dom.js"

export function diffPage(session, onCleanup) {
  const page = el("div", "page log")
  page.style.whiteSpace = "pre-wrap"
  page.style.overflowWrap = "anywhere"
  page.style.fontFamily = "monospace"
  let stop
  page.addEventListener("together-diff", () => {
    if (page.hidden) {
      stop?.()
      stop = undefined
    } else {
      stop ??= watchDiff(session.server.client, session.id, (text) => {
        page.textContent = text
      })
    }
  })
  onCleanup(() => stop?.())
  return page
}
