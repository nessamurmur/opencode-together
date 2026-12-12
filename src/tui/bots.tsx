import type { LocationRef } from "@opencode/client"
import type { Plugin } from "@opencode/plugin/tui"
import type { SelectRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, onMount, Show } from "solid-js"
import { openBotChat } from "../bots/chat.ts"
import type { BotList } from "../bots/rpc.ts"
import type { Bot } from "../bots/store.ts"
import { retryUnavailable } from "../client.ts"
import { Together } from "../rpc.ts"
import { BotView } from "./bot-view.tsx"
import { rpcMessage } from "./seat.ts"
import { accent, muted } from "./shared.ts"

const pickerName = "together.bots"

export function registerBots(ctx: Plugin.Context) {
  const { router, panel } = ctx.ui
  let previous: string | undefined
  const back = () => {
    if (!previous || !panel.open(previous)) panel.close()
  }
  ctx.ui.slot({
    append: "session.panel",
    render: (input) => (
      <Show when={input.name === pickerName}>
        <Bots ctx={ctx} location={ctx.data.session.get(input.sessionID)?.location} back={back} />
      </Show>
    ),
  })
  router.register({
    name: "bots",
    render: () => <Bots ctx={ctx} location={ctx.location} back={() => router.navigate({ type: "home" })} />,
  })
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: pickerName,
        title: "Manage bots",
        slash: { name: "bots" },
        run() {
          if (router.current().type === "session") {
            previous = panel.current()?.name
            panel.open(pickerName, { presentation: "fullscreen" })
            return
          }
          router.navigate({ type: "plugin", name: "bots" })
        },
      },
    ],
  }))
}

function Bots({ ctx, location, back }: { ctx: Plugin.Context; location?: LocationRef; back: () => void }) {
  const { dialog } = ctx.ui
  const dimensions = useTerminalDimensions()
  const rpc = ctx.client.rpc(Together)
  const [bots, setBots] = createSignal<Bot[]>([])
  const [opened, setOpened] = createSignal<Bot>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  let picker: SelectRenderable | undefined

  async function refresh(change?: () => Promise<void>) {
    setBusy(true)
    setError("")
    try {
      await change?.()
      const list = (await retryUnavailable(() => rpc.listBots({}, { location }))) as BotList
      setBots(list.bots)
    } catch (cause) {
      setError(rpcMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function create() {
    const name = (await dialog.prompt({ title: "Bot name" }))?.trim()
    if (!name) return
    const job = (await dialog.prompt({ title: `One job for ${name}` }))?.trim()
    if (job) await rpc.createBot({ name, job }, { location })
  }

  async function remove() {
    const bot: Bot | undefined = picker?.getSelectedOption()?.value
    if (!bot) return
    if (await dialog.confirm({ title: `Delete ${bot.name}?`, message: bot.job, label: { confirm: "Delete" } })) {
      await rpc.deleteBot({ id: bot.id }, { location })
    }
  }

  onMount(() => void refresh())
  ctx.keymap.layer(() => ({
    enabled: !opened(),
    priority: 1,
    commands: [
      { bind: "n", enabled: !busy(), run: () => refresh(create) },
      { bind: "d", enabled: !busy() && bots().length > 0, run: () => refresh(remove) },
      { bind: "escape", run: back },
    ],
  }))

  const list = (
    <box visible={!opened()} flexGrow={1} paddingX={2} paddingY={1} gap={dimensions().height < 14 ? 0 : 1}>
      <text fg={accent(ctx)}>
        <b>Bots</b>
      </text>
      <text fg={muted(ctx)}>Everyone on this server can see and delete these bots.</text>
      <Show when={error()}>
        <text fg={ctx.theme.text.base}>{error()}</text>
      </Show>
      <Show
        when={bots().length}
        fallback={
          <box flexGrow={1}>
            <text fg={ctx.theme.text.base}>{error() || busy() ? "" : "No bots yet. Press n to create one."}</text>
          </box>
        }
      >
        <select
          ref={(node: SelectRenderable) => {
            picker = node
          }}
          flexGrow={1}
          focused={!busy() && !opened()}
          onSelect={(index) => setOpened(bots()[index])}
          options={bots().map((bot) => ({ name: bot.name, description: bot.job, value: bot }))}
          itemSpacing={1}
          textColor={ctx.theme.text.base}
          focusedTextColor={ctx.theme.text.base}
          descriptionColor={muted(ctx)}
          selectedTextColor={accent(ctx)}
          selectedDescriptionColor={ctx.theme.text.base}
          selectedBackgroundColor={ctx.theme.background.raised.high}
          backgroundColor={ctx.theme.background.base}
          focusedBackgroundColor={ctx.theme.background.base}
        />
      </Show>
      <text fg={muted(ctx)}>
        {bots().length ? "↑↓ select    enter open    n new    d delete    esc back" : "n new    esc back"}
      </text>
    </box>
  )
  return (
    <>
      {list}
      <Show when={opened()} keyed>
        {(bot: Bot) => (
          <BotView
            ctx={ctx}
            bot={bot}
            openChat={() => openBotChat(ctx.client, bot, location)}
            back={() => setOpened(undefined)}
          />
        )}
      </Show>
    </>
  )
}
