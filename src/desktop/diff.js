import { watchDiff } from "../diff-files.ts"
import { el } from "./dom.js"

export function diffPage(session, onCleanup) {
  const page = el("div", "page log")
  page.style.whiteSpace = "pre-wrap"
  page.style.overflowWrap = "anywhere"
  page.style.fontFamily = "monospace"
  let stop, title, tab
  function fromTab(event) {
    if (!event.defaultPrevented) page.onkeydown(event)
  }
  function close() {
    tab?.removeEventListener("keydown", fromTab)
    stop?.()
    stop = undefined
  }
  function draw(view) {
    page.onkeydown = (event) => {
      const key = { ArrowUp: "up", ArrowDown: "down", Enter: "return", ArrowLeft: "left" }[event.key]
      if (key && view.key?.(key)) {
        event.preventDefault()
        event.stopPropagation()
        page.focus()
      }
    }
    const scrollTop = title === view.title ? page.scrollTop : 0
    page.textContent = view.notice ?? ""
    title = view.title
    function button(label, file) {
      const node = el("button", "", label)
      node.tabIndex = -1
      node.style.cssText = "flex:none;text-align:left;white-space:pre-wrap"
      node.onclick = () => {
        page.focus()
        view.pick(file)
      }
      page.append(node)
      if (file === view.selected) {
        node.style.color = "var(--accent)"
        node.style.fontWeight = "bold"
        node.scrollIntoView({ block: "nearest" })
      }
      return node
    }
    for (const row of view.rows) button(row.label, row.file)
    if (!title) return
    const back = button(title)
    back.style.cssText +=
      ";position:sticky;top:-14px;border-radius:0;background:var(--v2-background-bg-layer-01,var(--background-base))"
    for (const { text, color } of view.blocks) {
      const block = el("div", "", text)
      block.style.flex = "none"
      if (color) block.style.color = `light-dark(${color.light},${color.dark})`
      page.append(block)
    }
    page.scrollTop = scrollTop
  }
  page.addEventListener("together-diff", () => {
    if (page.hidden) return close()
    if (stop) return
    tab = document.activeElement
    tab?.addEventListener("keydown", fromTab)
    stop = watchDiff(session.server.client, session.id, draw)
  })
  onCleanup(close)
  return page
}
