import { botMethods, skillText } from "../bots/rpc.ts"
import { botChat } from "./bot-chat.js"
import { el } from "./dom.js"
import { retryUnavailable } from "./room.js"

const css = `
.together-bots{
  display:flex;flex-direction:column;gap:6px;max-height:45%;padding:4px 8px 12px;overflow:auto;
  font-size:12px;line-height:1.4;color:var(--text-strong);overflow-wrap:anywhere;app-region:no-drag;
  & :is(header,li){display:flex;align-items:center;justify-content:space-between;gap:4px}
  & :is(header,strong){font-size:13px;font-weight:600}
  & ul{flex:none}
  & p:empty,& ul:empty{display:none}
  & button{border-radius:6px;cursor:pointer;padding:5px}
  & button:hover,& li:focus-within{background:var(--surface-base-hover)}
  & button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
  & .bot{flex:1;text-align:left;min-width:0}
  & .bot span{display:block}
  & footer{white-space:pre-wrap}
}
.together-bot-chat[open]{
  width:min(660px,92vw);height:580px;max-height:90vh;margin:auto;padding:22px;gap:12px;
  background:var(--background-base);border-radius:14px;font-size:14px;line-height:1.5;
  &::backdrop{background:#0006}
  & strong{font-size:18px}
  & strong,& .job{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  & button{padding-inline:10px}
  & [aria-pressed=true]{font-weight:600;box-shadow:inset 0 -2px currentColor}
  & :focus-visible{outline:2px solid currentColor}
  & .chat:not([hidden]){display:flex;flex-direction:column;gap:12px;min-height:0;flex:1}
  & .log,& .empty{flex:1;overflow:auto}
  & .log p{white-space:pre-wrap;margin-bottom:10px}
  & input{width:100%;padding:9px;border-radius:6px;border:1px solid currentColor;margin-top:6px}
  & footer,& .job{color:var(--text-base)}
}
`

export function botSection(ctx, rpc, location) {
  const add = el("button", "new", "New")
  const list = el("ul")
  const message = el("p")
  message.role = "status"
  const hint = el("footer")
  const section = el(
    "section",
    "together-bots",
    el("header", "", el("strong", "", "Bots"), add),
    el("p", "", "Everyone on this server can see and delete these bots."),
    message,
    list,
    hint,
  )
  section.ariaLabel = "Bots"
  const { dialogs } = ctx
  const { client, data } = ctx.sessions.current().server
  let bots = []
  let busy = false
  let dialog

  async function create() {
    const name = (await dialogs.prompt({ title: "Bot name" }))?.trim()
    if (!name) return
    const job = (await dialogs.prompt({ title: `One job for ${name}` }))?.trim()
    if (job) return rpc.createBot({ name, job }, { location })
  }

  function remove(bot) {
    return refresh(async () => {
      const title = `Delete ${bot.name}?`
      if (await dialogs.confirm({ title, description: bot.job, confirm: "Delete", danger: true })) {
        await rpc.deleteBot({ id: bot.id }, { location })
      }
    })
  }

  function row(bot) {
    const view = el("button", "bot", el("strong", "", bot.name), el("span", "", bot.job))
    view.onclick = () => {
      const room = ctx.sessions.current()?.id
      dialog = botChat({ client, data, rpc, location, bot, room }, () => {
        dialog = undefined
        if (section.isConnected) void refresh()
      })
    }
    const del = el("button", "", "Delete")
    del.ariaLabel = `Delete ${bot.name}`
    del.onclick = () => remove(bot)
    const skills = el("button", "", "Skills")
    skills.ariaLabel = `Skills for ${bot.name}`
    skills.onclick = async () => {
      try {
        const result = await rpc.listBots({ skillsFor: bot.id }, { location })
        await dialogs.alert({ title: `${bot.name} skills`, description: skillText(result.skills) })
      } catch (error) {
        message.textContent = error?.message ?? String(error)
      }
    }
    return el("li", "", view, skills, del)
  }

  const selected = () => Array.from(list.children).findIndex((item) => item.contains(document.activeElement))
  const focus = (index) => (list.children[index]?.children[0] ?? add).focus()
  async function refresh(change) {
    if (busy || dialog?.open) return
    busy = true
    message.textContent = ""
    try {
      const created = await change?.()
      const next = await retryUnavailable(() => rpc.listBots({}, { location }))
      const index = selected()
      const id = created?.id ?? bots[index]?.id
      bots = next.bots
      list.replaceChildren(...bots.map(row))
      if (!bots.length) message.textContent = "No bots yet. Press n to create one."
      const match = bots.findIndex((bot) => bot.id === id)
      if (match >= 0) focus(match)
      else if (index >= 0) focus(Math.min(index, bots.length - 1))
    } catch (error) {
      message.textContent = error?.message ?? String(error)
    } finally {
      busy = false
      hint.textContent = bots.length ? "↑↓ select    enter open    n new    d delete    esc back" : "n new    esc back"
    }
  }

  add.onclick = () => refresh(create)
  section.onkeydown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
    const index = selected()
    if (event.key === "n") void refresh(create)
    else if (event.key === "d" && index >= 0) void remove(bots[index])
    else if (event.key === "ArrowDown") focus(Math.min(index + 1, bots.length - 1))
    else if (event.key === "ArrowUp") focus(Math.max(0, index - 1))
    else if (event.key === "Escape") {
      event.target.blur()
      ctx.screen.current()?.composer.focus()
    } else return
    event.preventDefault()
    event.stopPropagation()
  }
  return { section, refresh: () => refresh(), close: () => dialog?.close() }
}

export function sessionList(node) {
  const selector = '[data-slot="vertical-tabs"], [data-slot="sidebar-recent"]'
  return node.matches?.(selector) ? node : node.querySelector?.(selector)
}

export function botTarget(ctx, list) {
  const session = ctx.sessions.current()
  if (list && session) return { list, client: session.server.client, location: session.location }
}

export function registerBots(ctx) {
  const { Style, createKeyed } = require("@opencode/plugin/gui")
  const { createSignal, onCleanup } = require("solid-js")
  ctx.add(Style, css)
  const shortcut = (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return
    const digit = /^Digit([1-4])$/.exec(event.code)?.[1]
    const tab = digit && document.querySelector(`.together-bot-chat[open] [aria-keyshortcuts="Alt+${digit}"]`)
    if (!tab) return
    event.preventDefault()
    event.stopImmediatePropagation()
    tab.click()
  }
  window.addEventListener("keydown", shortcut, true)
  onCleanup(() => window.removeEventListener("keydown", shortcut, true))
  const [sidebar, setSidebar] = createSignal(sessionList(document))
  const observer = new MutationObserver((changes) => {
    if (sidebar()?.isConnected) return
    setSidebar(null)
    for (const change of changes) {
      for (const node of change.addedNodes) {
        const list = sessionList(node)
        if (list?.isConnected) return setSidebar(list)
      }
    }
  })
  observer.observe(document.body, { childList: true, subtree: true })
  onCleanup(() => observer.disconnect())
  createKeyed(
    () => botTarget(ctx, sidebar()),
    ({ list, client, location }) => {
      const rpc = client.rpc({ id: "together", methods: botMethods, events: {} })
      const { section, refresh, close } = botSection(ctx, rpc, location)
      list.before(section)
      void refresh()
      window.addEventListener("focus", refresh)
      onCleanup(() => {
        window.removeEventListener("focus", refresh)
        section.remove()
        close()
      })
    },
  )
}
