import { el } from "./dom.js"
import { retryUnavailable } from "./room.js"

export function botChat({ client, data, rpc, location, bot }) {
  const tabs = ["Chat", "Routines", "Computer", "Reports"]
  const hints = ["No messages yet.", "No routines yet.", "No computer running.", "No reports yet."]

  async function open() {
    const { bots, chat } = await retryUnavailable(() => rpc.listBots({ chatFor: bot.id }, { location }))
    if (!bots.some((entry) => entry.id === bot.id)) throw new Error("Bot deleted.")
    if (!chat) throw new Error("This server does not support bot chat.")
    const session = await client.session.create({ ...chat, location })
    const rule = session.permissions?.length === 1 && session.permissions[0]
    const denied = rule && rule.action === "*" && rule.resource === "*" && rule.effect === "deny"
    if (!denied || session.metadata?.botID !== bot.id || !session.agent || session.agent !== chat.agent)
      throw new Error("This session no longer matches the bot or its permissions.")
    if (!session.time.archived) await client.session.update({ sessionID: session.id, archived: true })
    for (let attempt = 0; attempt <= 20; attempt++) {
      const agents = await client.agent.list({ location: session.location })
      if (agents.data.some((agent) => agent.id === session.agent && agent.system === bot.job.trim())) return session
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error("OpenCode could not load the bot agent.")
  }

  const close = el("button", "", "×")
  close.ariaLabel = "Back"
  const buttons = tabs.map((name) => el("button", "", name))
  for (const [i, button] of buttons.entries()) button.onclick = () => select(i)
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
  const header = el("header", "", el("strong", "", bot.name), close)
  const footer = el("footer", "", "tab next    Alt+1–4    esc back")
  const dialog = el("dialog", "together-bots together-bot-chat", header, el("p", "job", bot.job))
  dialog.append(nav, chat, empty, footer)
  dialog.ariaLabel = bot.name
  nav.hidden = compose.hidden = true
  let tab = 0
  function select(i) {
    tab = i
    for (const [index, button] of buttons.entries()) button.ariaPressed = String(i === index)
    chat.hidden = i !== 0
    empty.textContent = i ? hints[i] : ""
    if (!i && !compose.hidden) field.focus()
    else buttons[i].focus()
  }

  let sessionID, newest, stream, unsubscribe
  let version = 0
  let sending = false
  function showError(cause) {
    nav.hidden = false
    if (compose.hidden) saved.textContent = hints[0]
    error.textContent = cause?.message ?? String(cause)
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
      await client.session.prompt({ sessionID: session.id, text: value.trim() })
      if (field.value === value) field.value = ""
    } catch (cause) {
      showError(cause)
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
        const text = m.content.map((part) => (part.type === "text" ? part.text : "")).join("")
        saved.append(el("p", "", el("b", "", bot.name), "  ", text || m.error?.message || ""))
        if (m.id === stream) live.textContent = ""
      }
      if (!saved.childElementCount) saved.textContent = hints[0]
      if (follow) log.scrollTop = log.scrollHeight
    } catch (cause) {
      if (request === version) showError(cause)
    }
  }

  dialog.onkeydown = (event) => {
    if (event.isComposing || event.metaKey || event.ctrlKey) return
    const key = event.key
    if (event.altKey && /^[1-4]$/.test(key)) select(Number(key) - 1)
    else if (key === "Tab") select((tab + 1) % tabs.length)
    else if (key === "Escape") dialog.close()
    else if (key === "Enter" && event.target === field) void send()
    else if (!tab && (key === "PageUp" || key === "PageDown"))
      log.scrollBy(0, log.clientHeight * (key === "PageUp" ? -1 : 1))
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  close.onclick = () => dialog.close()
  dialog.onclose = () => {
    version++
    unsubscribe?.()
    dialog.remove()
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
        if (event.type === "session.idle" || event.type === "session.inbox.delivered") return refresh()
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
    .catch(showError)
  return dialog
}
