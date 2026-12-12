import { assistantText, openBotChat } from "../bots/chat.ts"
import { reports } from "../bots/reports.ts"
import { el } from "./dom.js"

export function botChat({ client, data, rpc, location, bot, room }, back) {
  const tabs = ["Chat", "Routines", "Computer", "Reports"]
  const hints = ["No messages yet.", "No routines yet.", "No computer running.", "No reports yet."]

  const open = () => openBotChat(client, bot, location, rpc)

  const close = el("button", "", "×")
  close.ariaLabel = "Back"
  const buttons = tabs.map((name) => el("button", "", name))
  for (const [i, button] of buttons.entries()) {
    button.ariaKeyShortcuts = `Alt+${i + 1}`
    button.onclick = () => select(i)
  }
  const nav = el("nav", "", ...buttons)
  const saved = el("div", "", "Opening chat…")
  const live = el("p")
  const log = el("div", "log", saved, live)
  log.role = "log"
  const error = el("p")
  error.role = "status"
  const field = el("input")
  field.placeholder = `Message ${bot.name} · Enter sends`
  const compose = el("div", "", el("p", "", "Everyone on this server can read this chat."), field)
  const chat = el("div", "chat", log, error, compose)
  const empty = el("p", "empty")
  const reportStatus = el("p", "", "Opening chat…")
  const reportList = el("div")
  const reportLog = el("div", "log", reportStatus, reportList)
  const header = el("header", "", el("strong", "", bot.name), close)
  const footer = el("footer", "", "tab next    Alt+1–4    esc back")
  const dialog = el("dialog", "together-bots together-bot-chat", header, el("p", "job", bot.job))
  dialog.append(nav, chat, empty, reportLog, footer)
  dialog.ariaLabel = bot.name
  nav.hidden = compose.hidden = true
  let tab = 0
  function select(i) {
    tab = i
    for (const [index, button] of buttons.entries()) button.ariaPressed = String(i === index)
    chat.hidden = i !== 0
    reportLog.hidden = i !== 3
    empty.textContent = i === 1 || i === 2 ? hints[i] : ""
    if (!i && !compose.hidden) field.focus()
    else buttons[i].focus()
  }

  let sessionID, newest, stream, unsubscribe
  let version = 0
  let sending = false
  function loadError(cause) {
    nav.hidden = false
    if (compose.hidden) saved.textContent = hints[0]
    reportStatus.textContent = error.textContent = cause?.message ?? String(cause)
  }

  async function send() {
    const value = field.value
    if (sending || !value.trim()) return
    sending = true
    error.textContent = ""
    try {
      const session = await open()
      if (!session.model && !(await client.model.default({ location: session.location })).data)
        throw new Error("Choose a model for this project before sending.")
      const metadata = room ? { togetherRoom: room } : undefined
      await client.session.prompt({ sessionID: session.id, text: value.trim(), metadata })
      if (field.value === value) field.value = ""
    } catch (cause) {
      error.textContent = cause?.message ?? String(cause)
    }
    sending = false
  }

  const atEnd = () => log.scrollHeight - log.scrollTop <= log.clientHeight + 1
  async function refresh() {
    const request = ++version
    const fresh = []
    let cursor
    try {
      pages: do {
        const page = await client.message.list({ sessionID, cursor })
        if (request !== version) return
        for (const m of page.data) {
          if (m.id === newest) break pages
          if (m.type !== "assistant" || m.time.completed !== undefined) fresh.push(m)
        }
        cursor = page.cursor.next
      } while (cursor)
      const follow = atEnd()
      if (compose.hidden) {
        nav.hidden = compose.hidden = false
        error.textContent = ""
        select(tab)
      }
      if (!saved.childElementCount) saved.textContent = ""
      for (const m of fresh.reverse()) {
        newest = m.id
        if (m.type === "user") saved.append(el("p", "", el("b", "", "Member"), "  ", m.text))
        if (m.type === "idle" && m.error) saved.append(el("p", "", m.error.message))
        if (m.type !== "assistant") continue
        for (const { title, body } of reports(m)) reportList.prepend(el("p", "", el("b", "", title), "\n", body))
        saved.append(el("p", "", el("b", "", bot.name), "  ", assistantText(m)))
        if (m.id === stream) live.textContent = ""
      }
      if (!saved.childElementCount) saved.textContent = hints[0]
      reportStatus.textContent = reportList.childElementCount ? "" : hints[3]
      if (follow) log.scrollTop = log.scrollHeight
    } catch (cause) {
      if (request === version) loadError(cause)
    }
  }

  dialog.onkeydown = (event) => {
    if (event.isComposing || event.metaKey || event.ctrlKey) return
    const key = event.key
    if (key === "Tab") select((tab + 1) % tabs.length)
    else if (key === "Escape") dialog.close()
    else if (key === "Enter" && event.target === field) void send()
    else if ((!tab || tab === 3) && (key === "PageUp" || key === "PageDown")) {
      const current = tab === 3 ? reportLog : log
      current.scrollBy(0, current.clientHeight * (key === "PageUp" ? -1 : 1))
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  close.onclick = () => dialog.close()
  dialog.onclose = () => {
    version++
    unsubscribe?.()
    dialog.remove()
    back()
  }
  document.body.append(dialog)
  dialog.showModal()
  select(0)
  open()
    .then((session) => {
      if (!dialog.open) return
      sessionID = session.id
      unsubscribe = data.listen(({ details: event }) => {
        if (event.type === "server.connected") return refresh()
        if (event.data?.sessionID !== sessionID) return
        if (
          event.type === "session.idle" ||
          event.type === "session.step.ended" ||
          event.type === "session.inbox.delivered"
        )
          return refresh()
        if (event.type !== "session.text.delta") return
        const { assistantMessageID, delta } = event.data
        const follow = atEnd()
        if (stream !== assistantMessageID) live.replaceChildren(el("b", "", bot.name), "  ")
        stream = assistantMessageID
        live.append(delta)
        if (follow) log.scrollTop = log.scrollHeight
      })
      void refresh()
    })
    .catch(loadError)
  return dialog
}
