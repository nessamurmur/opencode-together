import { el } from "./dom.js"

function tabStrip(pages, onSelect) {
  const tabs = el("div", "views")
  tabs.role = "tablist"
  tabs.ariaLabel = "Room views"
  const buttons = Object.keys(pages).map((name, index) => {
    const button = el("button", "", name)
    button.role = "tab"
    button.title = `${name} · Alt+${index + 1}`
    button.setAttribute("aria-keyshortcuts", `Alt+${index + 1}`)
    button.id = `view-${crypto.randomUUID()}`
    const page = pages[name]
    page.role = "tabpanel"
    page.id = `${button.id}-page`
    page.tabIndex = 0
    button.setAttribute("aria-controls", page.id)
    page.setAttribute("aria-labelledby", button.id)
    button.onclick = () => select(index)
    button.onkeydown = (event) => {
      const last = buttons.length - 1
      const next = {
        ArrowLeft: index ? index - 1 : last,
        ArrowRight: index === last ? 0 : index + 1,
        Home: 0,
        End: last,
      }[event.key]
      if (next === undefined) return
      event.preventDefault()
      event.stopPropagation()
      select(next)
    }
    tabs.append(button)
    return button
  })
  function select(index, focus = true) {
    buttons.forEach((button, i) => {
      button.ariaSelected = String(i === index)
      button.tabIndex = i === index ? 0 : -1
      Object.values(pages)[i].hidden = i !== index
    })
    if (focus) buttons[index].focus()
    if (!pages.Summary.hidden) pages.Summary.dispatchEvent(new Event("together-summary", { bubbles: true }))
    pages.Diff.dispatchEvent(new Event("together-diff"))
    onSelect(index)
  }
  return { tabs, select }
}

export { tabStrip }
