import { reportByline } from "../bots/reports.ts"
import { invite, LAN_WARNING } from "../tui/invite.ts"
import { diffPage } from "./diff.js"
import { el } from "./dom.js"
import { draftText, problemText, submitDraft } from "./draft.js"
import { planPage } from "./plan.js"
import { tabStrip } from "./tabs.js"

function desktopLayout(width, preferred = 360) {
  const chat = width < 800 ? width : Math.max(320, Math.min(preferred, width - 480, 420))
  return { session: width - chat, chat, divider: 0 }
}

function roster(members, me, expanded = false) {
  const people = [...members].sort((a, b) => Number(b.memberID === me) - Number(a.memberID === me))
  return expanded ? { people, more: 0 } : { people: people.slice(0, 6), more: Math.max(0, people.length - 6) }
}

const waiting = {
  connecting: "Connecting to the room…",
  offline: "Can't reach the room. Trying again…",
  unavailable: "This server has no room yet. OpenCode Together needs to be installed on the host.",
}

/** The status line to show instead of the room, or undefined once we are in. */
function statusText(state) {
  if (state.status === "joined") return undefined
  return state.unavailable ? waiting.unavailable : waiting[state.status]
}

export async function desktopInvite(session, confirm) {
  const { client, url } = session.server
  const [{ urls }, { code, expires_in }] = await Promise.all([client.server.info(), client.server.pair()])
  const publicUrl = /^https:\/\//i.test(url) ? url : undefined
  const input = { urls, publicUrl, code, expiresInSeconds: expires_in, sessionID: session.id }
  const made = invite(input)
  if (made.kind !== "lan") return made
  return (await confirm()) ? invite({ ...input, insecure: true }) : undefined
}

function createView({ ctx, seat, root, panel, back, divider, setCount, createEffect, onCleanup }) {
  const { room, drafts, key } = seat
  const mobile = panel.placement() === "mobile"
  const icon = (name) => ctx.ui.Icon({ name })
  const empty = el(
    "div",
    "empty",
    icon("speech-bubble"),
    el("p", "", "Only you are here. Select Invite to share this room."),
  )
  const share = el("button", "more", "Invite")
  share.onclick = async () => {
    const session = ctx.sessions.current()
    if (session?.key !== key) return
    share.disabled = true
    try {
      const made = await desktopInvite(session, () =>
        ctx.dialogs.confirm({ title: "Do you trust this network?", description: LAN_WARNING, confirm: "Copy link" }),
      )
      if (!made || ctx.sessions.current()?.key !== key) return
      if (made.kind !== "line") return ctx.toast.show({ title: made.message, variant: "error" })
      await ctx.system.copy(made.line)
      const terminal = await ctx.dialogs.confirm({
        title: "Invite link copied",
        description: made.summary,
        cancel: "Done",
        confirm: "Copy terminal command",
      })
      if (terminal) {
        await ctx.system.copy(made.terminal)
        ctx.toast.show({ title: "Terminal command copied", variant: "success" })
      }
    } catch {
      ctx.toast.show({ title: "Could not copy an invite. Check the server and clipboard access.", variant: "error" })
    } finally {
      share.disabled = false
    }
  }
  const exit = el("button", "back", icon("arrow-left"), "Back to session")
  exit.ariaLabel = "Back to session"
  const close = el("button", "close", icon("chevron-right"))
  close.title = close.ariaLabel = "Collapse room chat"
  close.onclick = exit.onclick = back
  const note = el("p", "note", "The window is narrow, so Room opens on its own screen.")
  const count = el("small")
  const list = el("ul")
  list.ariaLabel = "People in the room"
  const log = el("div", "log")
  log.role = "region"
  log.ariaLabel = "Room messages"
  log.tabIndex = 0
  const input = el("textarea")
  input.placeholder = input.ariaLabel = "Message the room"
  const send = el("button", "send", "Send")
  const error = el("div")
  error.role = "alert"
  const hint = el("div", "hint")
  const help = el("p", "", "Only people in this room see this. The agent doesn't.")
  input.ariaDescribedByElements = [hint, help]
  const footer = el("footer", "", error, el("div", "field", input, send), hint, help)
  const chat = el("div", "page", list, log, footer)
  const notice = (title, body) => el("div", "page", el("div", "notice", el("b", "", title), el("p", "", body)))
  const plan = planPage(ctx.sessions.current(), onCleanup)
  const pages = {
    Chat: chat,
    Summary: notice("Room summary", "Run /summary in the terminal to review a draft and send it to the agent."),
    Plan: plan.page,
    Diff: diffPage(seat.session, onCleanup),
  }
  let expanded = false
  let pinned = true
  const show = () => {
    plan.show(panel.visible())
    if (panel.visible() && !chat.hidden && pinned) {
      setCount(0)
      requestAnimationFrame(bottom)
    }
  }
  const { tabs, select } = tabStrip(pages, show)
  const header = el("header", "", el("b", "", "Room"), count, share, close)
  root.replaceChildren(exit, note, header, tabs, ...Object.values(pages))
  const shortcut = (event) => {
    if (!panel.visible() || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || event.isComposing)
      return
    const index = ["Digit1", "Digit2", "Digit3", "Digit4"].indexOf(event.code)
    if (index < 0) return
    event.preventDefault()
    event.stopPropagation()
    select(index)
  }
  window.addEventListener("keydown", shortcut, true)
  onCleanup(() => window.removeEventListener("keydown", shortcut, true))
  function sync() {
    const n = Array.from(draftText(input.value)).length
    send.disabled = !n || n > 2000 || room.state.status !== "joined"
    hint.replaceChildren()
    if (n) hint.append("Enter sends · Shift+Enter new line")
    if (n >= 1800)
      hint.append(el("b", "", n > 2000 ? problemText({ type: "invalid_text" }) : `${2000 - n} characters left`))
  }
  createEffect(() => {
    if (!drafts.value) return
    const text = drafts.value[key] ?? ""
    if (input.value !== text) {
      input.value = text
      sync()
      input.scrollTop = input.scrollHeight
    }
  })
  input.oninput = () => {
    sync()
    const text = input.value
    drafts.update((values) => {
      if (text) values[key] = text
      else delete values[key]
    })
  }
  send.onclick = async () => {
    const pending = submitDraft(input, room.say, seat)
    sync()
    input.focus()
    const problem = await pending
    error.textContent = problem ? problemText(problem) : ""
    if (problem) sync()
  }
  root.onkeydown = (event) => {
    if (event.isComposing) return
    if (event.key === "Escape") {
      event.stopPropagation()
      if (root.classList.contains("single")) back()
      else ctx.screen.current()?.composer.focus()
    }
    if (event.target === input && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      send.click()
    }
  }
  const bottom = () => {
    log.scrollTop = log.scrollHeight
  }
  log.onscroll = () => {
    if (!panel.visible() || chat.hidden) return
    pinned = log.scrollTop + log.clientHeight >= log.scrollHeight - 4
    if (pinned) setCount(0)
  }
  select(0, false)
  const observer = new ResizeObserver(() => {
    if (pinned) bottom()
  })
  observer.observe(log)
  onCleanup(() => observer.disconnect())

  function who(node, member, message = false) {
    const self = member.memberID === room.me
    const name = el(message ? "b" : "span", "name", self && message ? "You" : member.name)
    name.title = member.name
    node.style.setProperty("--person", member.colour[ctx.appearance.mode()])
    node.append(el("span", "icon", member.icon), el("span", "identity-ring", member.initial), name)
    if (!message && self) node.append(el("small", "", "(you)"))
    return node
  }
  function draw({ members, messages }) {
    const { people, more } = roster(members, room.me, expanded)
    const summary = members.length === 1 ? "Just you" : `${members.length} in the room`
    count.textContent = `· ${statusText(room.state) ?? summary}`
    list.replaceChildren(...people.map((member) => who(el("li"), member)))
    if (more) {
      const button = el("button", "more", `+${more} more`)
      button.title = button.ariaLabel = "Show everyone in the room"
      button.onclick = () => {
        expanded = true
        draw(room.state)
        list.tabIndex = 0
        list.focus()
        list.scrollTop = list.children[5].offsetHeight * 5
      }
      list.append(el("li", "", button))
    }
    const content = document.createDocumentFragment()
    if (!messages.length && members.length === 1) content.append(empty)
    let prev
    let group
    for (const m of messages) {
      const title = m.reportTitle
      const divider = m.id === seat.first
      if (divider) content.append(el("div", "divider", "New messages"))
      if (title || divider || prev?.from.memberID !== m.from.memberID || m.at - prev.at > 120000) {
        const head = title
          ? el("div", "who", el("b", "name", reportByline(m.from)))
          : who(el("div", "who"), m.from, true)
        head.append(el("time", "", new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })))
        group = el("article", m.from.memberID === room.me ? "mine" : "", head)
        group.style.setProperty("--person", m.from.colour[ctx.appearance.mode()])
        content.append(group)
      }
      if (title) group.append(el("p", "", el("b", "", title)))
      group.append(el("p", "", m.text))
      prev = m
    }
    log.replaceChildren(content)
    if (pinned) bottom()
    sync()
  }
  createEffect(() => draw(room.state))
  onCleanup(room.subscribe(draw))
  root.classList.toggle("single", mobile)
  createEffect(() => {
    if (!panel.visible() || mobile) return root.classList.remove("solo")
    const row = root.closest("[data-pane-row]")
    if (!row) return
    const stored = ctx.layout.side.width("room") ?? 360
    if (stored !== divider.applied) divider.preferred = stored
    const resize = () => {
      const width = row.clientWidth - parseFloat(getComputedStyle(row).columnGap)
      const { session, chat } = desktopLayout(width, divider.preferred)
      root.classList.toggle("solo", !session)
      root.classList.toggle("single", !session)
      if (!session) return
      divider.applied = chat
      if (stored !== chat) ctx.layout.side.resize("room", chat)
    }
    const sizes = new ResizeObserver(resize)
    sizes.observe(row)
    onCleanup(() => sizes.disconnect())
  })
  return {
    reading: () => !chat.hidden && pinned,
    show,
    compose() {
      select(0, false)
      input.focus()
    },
  }
}

export { createView, desktopLayout, roster }
