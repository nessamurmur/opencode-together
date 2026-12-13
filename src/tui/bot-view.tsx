import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { assistantText, messagesSince, promptBot } from "../bots/chat.ts"
import { reports } from "../bots/reports.ts"
import { type BotList, botMethods, skillText } from "../bots/rpc.ts"
import type { Bot } from "../bots/store.ts"
import { roomSeats } from "./chat.tsx"
import { rpcMessage } from "./seat.ts"
import { accent, muted, press } from "./shared.ts"

const tabs = [
  { name: "Chat", empty: "No messages yet." },
  { name: "Routines", empty: "No routines yet." },
  { name: "Computer", empty: "No computer running." },
  { name: "Reports", empty: "No reports yet." },
] as const

export function BotView({
  ctx,
  bot,
  openChat,
  back,
}: {
  ctx: Plugin.Context
  bot: Bot
  openChat: () => Promise<Pick<SessionInfo, "id" | "location" | "model">>
  back: () => void
}) {
  const [tab, select] = createSignal(0)
  const [sessionID, setSessionID] = createSignal<string>()
  const [error, setError] = createSignal("")
  const [sendError, setSendError] = createSignal("")
  let field: InputRenderable
  let log: ScrollBoxRenderable
  let reportLog: ScrollBoxRenderable
  const currentLog = () => (tab() === 3 ? reportLog : log)
  let sending = false

  const [history, setHistory] = createSignal<SessionMessageInfo[]>()
  const [stream, setStream] = createSignal<{ id: string; text: string }>()
  let version = 0

  async function refresh(id: string) {
    const request = ++version
    try {
      const saved = history() ?? []
      const complete = await messagesSince(ctx.client, id, saved.at(-1)?.id)
      if (request !== version) return
      setError("")
      setHistory([...saved, ...complete])
      if (complete.some((m) => m.id === stream()?.id)) setStream(undefined)
    } catch (cause) {
      if (request === version) setError(rpcMessage(cause))
    }
  }

  onMount(async () => {
    try {
      setSessionID((await openChat()).id)
    } catch (cause) {
      setError(rpcMessage(cause))
    }
  })
  createEffect(
    on(sessionID, (watching) => {
      if (!watching) return
      void refresh(watching)
      onCleanup(
        ctx.data.listen(({ details: event }) => {
          if (event.type === "server.connected") return void refresh(watching)
          if (event.type === "session.text.delta" && event.data.sessionID === watching) {
            const { assistantMessageID: id, delta } = event.data
            setStream((last) => ({ id, text: (last?.id === id ? last.text : "") + delta }))
          }
          if (
            (event.type === "session.inbox.delivered" ||
              event.type === "session.step.ended" ||
              event.type === "session.idle") &&
            event.data.sessionID === watching
          )
            void refresh(watching)
        }),
      )
    }),
  )

  const messages = () =>
    (history() ?? [])
      .filter((m) => m.type === "user" || m.type === "assistant" || m.type === "idle")
      .filter((m) => m.type !== "idle" || m.error)

  const loading = () => !history() && !error()

  async function send(value: string) {
    const id = sessionID()
    if (!id || sending || !value.trim()) return
    sending = true
    setSendError("")
    try {
      const route = ctx.ui.router.current()
      const seat = roomSeats.get(ctx)?.()
      const session = await openChat()
      if (!session.model && !(await ctx.client.model.default({ location: session.location })).data)
        throw new Error("Choose a model for this project before sending.")
      if (route.type === "session") await promptBot(ctx.client, session, value.trim(), route.sessionID, seat?.snapshot)
      else await ctx.client.session.prompt({ sessionID: session.id, text: value.trim() })
      if (!field.isDestroyed && field.value === value) field.clear()
    } catch (cause) {
      setSendError(rpcMessage(cause))
    } finally {
      sending = false
    }
  }

  async function showSkills() {
    const rpc = ctx.client.rpc({ id: "together", methods: botMethods, events: {} })
    try {
      const { skills } = (await rpc.listBots({ skillsFor: bot.id }, { location: ctx.location })) as BotList
      ctx.ui.dialog.show(() => {
        const size = useTerminalDimensions()
        let list: ScrollBoxRenderable
        ctx.keymap.layer(() => ({
          mode: "global",
          priority: 2,
          commands: [
            { bind: "pageup", run: () => list.scrollBy(-1, "viewport") },
            { bind: "pagedown", run: () => list.scrollBy(1, "viewport") },
            { bind: "return", run: () => ctx.ui.dialog.clear() },
          ],
        }))
        return (
          <box height={Math.max(3, Math.floor(size().height / 2))} paddingX={2}>
            <text fg={accent(ctx)}>
              <b>{bot.name} skills</b>
            </text>
            <scrollbox
              ref={(box: ScrollBoxRenderable) => {
                list = box
              }}
              flexGrow={1}
              flexBasis={0}
            >
              <text fg={ctx.theme.text.base} wrapMode="word">
                {skillText(skills)}
              </text>
            </scrollbox>
            <text fg={muted(ctx)} content="PgUp/PgDn scroll    esc back" />
          </box>
        )
      })
    } catch (cause) {
      ctx.ui.toast.show({ message: rpcMessage(cause), variant: "error" })
    }
  }

  ctx.keymap.layer(() => ({
    priority: 1,
    commands: [
      ...tabs.map((_, i) => ({ bind: `alt+${i + 1}`, run: () => select(i) })),
      { bind: "tab", run: () => select((current) => (current + 1) % tabs.length) },
      { bind: "pageup", enabled: tab() === 0 || tab() === 3, run: () => currentLog().scrollBy(-1, "viewport") },
      { bind: "pagedown", enabled: tab() === 0 || tab() === 3, run: () => currentLog().scrollBy(1, "viewport") },
      { bind: "alt+s", run: showSkills },
      { bind: "escape", run: back },
    ],
  }))

  return (
    <box flexGrow={1} paddingX={2} paddingY={1}>
      <text fg={accent(ctx)} wrapMode="none" truncate>
        <b>{bot.name}</b>
      </text>
      <text fg={muted(ctx)} wrapMode="none" truncate>
        {bot.job}
      </text>
      <box visible={!loading()} flexDirection="row" gap={1} flexWrap="wrap" flexShrink={0} marginTop={1}>
        <For each={tabs}>
          {({ name }, i) => (
            <text fg={tab() === i() ? accent(ctx) : ctx.theme.text.base} ref={press(() => select(i()))} wrapMode="none">
              {tab() === i() ? <b>[{name}]</b> : ` ${name} `}
            </text>
          )}
        </For>
      </box>
      <box visible={tab() === 0} flexGrow={1} minHeight={0} paddingTop={1}>
        <scrollbox
          ref={(box: ScrollBoxRenderable) => {
            log = box
          }}
          flexGrow={1}
          flexBasis={0}
          stickyScroll
          stickyStart="bottom"
        >
          <For each={messages()} fallback={<text fg={muted(ctx)}>{loading() ? "Opening chat…" : tabs[0].empty}</text>}>
            {(m) => {
              if (m.type === "idle") return <text fg={ctx.theme.text.base}>{m.error?.message}</text>
              return (
                <text fg={ctx.theme.text.base} wrapMode="word">
                  <b>{m.type === "user" ? "Member" : bot.name}</b>
                  {"  "}
                  {m.type === "user" ? m.text : assistantText(m)}
                </text>
              )
            }}
          </For>
          <Show when={stream()}>
            <text fg={ctx.theme.text.base} wrapMode="word">
              <b>{bot.name}</b>
              {"  "}
              {stream()?.text}
            </text>
          </Show>
        </scrollbox>
        <Show when={error() || sendError()}>
          <text fg={ctx.theme.text.base}>{error() || sendError()}</text>
        </Show>
        <Show when={sessionID() && history()}>
          <text fg={muted(ctx)}>Everyone on this server can read this chat.</text>
          <input
            ref={(input: InputRenderable) => {
              field = input
            }}
            focused={tab() === 0}
            placeholder={`Message ${bot.name} · Enter sends`}
            placeholderColor={accent(ctx)}
            textColor={ctx.theme.text.base}
            focusedTextColor={ctx.theme.text.base}
            onSubmit={send}
          />
        </Show>
      </box>
      <Show when={tab() === 3}>
        <scrollbox
          ref={(box: ScrollBoxRenderable) => {
            reportLog = box
          }}
          flexGrow={1}
          flexBasis={0}
          marginTop={1}
        >
          <Show when={error()}>
            <text fg={ctx.theme.text.base}>{error()}</text>
          </Show>
          <For
            each={history()?.flatMap(reports).reverse()}
            fallback={<text fg={muted(ctx)}>{error() ? "" : loading() ? "Opening chat…" : tabs[3].empty}</text>}
          >
            {({ title, body }) => (
              <text fg={ctx.theme.text.base} wrapMode="word" marginBottom={1}>
                <b>{title}</b>
                {"\n"}
                {body}
              </text>
            )}
          </For>
        </scrollbox>
      </Show>
      <Show when={tab() === 1 || tab() === 2}>
        <text flexGrow={1} marginTop={1} fg={ctx.theme.text.base}>
          {tabs[tab()].empty}
        </text>
      </Show>
      <text fg={muted(ctx)} content="tab next    Alt+1–4    Alt+S skills    esc back" />
    </box>
  )
}
