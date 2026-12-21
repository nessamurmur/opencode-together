import type { Plugin } from "@opencode/plugin/tui"
import { type Accessor, createMemo, For, Show } from "solid-js"
import type { Seat } from "./seat.ts"
import { accent, CONNECTING, NO_ROOM, NOT_IN_HOSTED_ROOM, plain } from "./shared.ts"
import { pickName, rosterOrder, senderLabels, type View } from "./view.ts"

export function createRoster(
  ctx: Plugin.Context,
  view: Accessor<View>,
  seat: Accessor<Seat | undefined>,
  notInHostedRoom?: Accessor<boolean>,
) {
  // Remembered for later joins in this run only: a name is not worth a file.
  let chosen: string | undefined

  const name = () =>
    pickName(process.env.OPENCODE_TOGETHER_NAME, chosen) ??
    pickName(process.env.OPENCODE_TOGETHER_HOST_LABEL, undefined)

  const showRoom = async (argument: string) => {
    if (/^name(\s|$)/.test(argument)) {
      const raw = argument.slice("name".length).trim()
      chosen = raw || undefined
      await seat()?.rename(name())
      return
    }
    if (argument) {
      ctx.ui.toast.show({ message: "Try /room, or /room name <your name>", variant: "warning" })
      return
    }
    const current = view()
    const label = current.status === "joined" && senderLabels(current.members, current.me)
    const body = label
      ? rosterOrder(current)
          .map((member) => label(member))
          .join("\n")
      : current.status === "connecting"
        ? CONNECTING
        : current.status === "failed"
          ? current.reason
          : NO_ROOM
    await ctx.ui.dialog.alert({
      title: "Room",
      message: notInHostedRoom?.() ? `${NOT_IN_HOSTED_ROOM}\n\n${body}` : body,
    })
  }

  return { name, showRoom }
}

export function Roster(props: {
  ctx: Plugin.Context
  view: Accessor<View>
  sessionID: string
  notInHostedRoom?: Accessor<boolean>
}) {
  const theme = props.ctx.theme
  const mine = createMemo(() => {
    const current = props.view()
    return current.status !== "idle" && current.room === props.sessionID ? current : undefined
  })
  const members = createMemo(() => {
    const current = mine()
    return current ? rosterOrder(current) : []
  })
  const label = createMemo(() => {
    const current = mine()
    return current?.status === "joined" ? senderLabels(current.members, current.me) : undefined
  })
  const reason = createMemo(() => {
    const current = mine()
    return current?.status === "failed" ? current.reason : undefined
  })

  const people = () => (
    <For each={members()}>
      {(member) => <text fg={plain ? theme.text.base : member.colour[props.ctx.themeMode]}>{label()?.(member)}</text>}
    </For>
  )

  return (
    <Show when={mine() || props.notInHostedRoom?.()}>
      <box flexShrink={0}>
        <text fg={theme.text.base}>
          <b>Room</b>
        </text>
        <Show when={props.notInHostedRoom?.()}>
          <text fg={accent(props.ctx)}>{NOT_IN_HOSTED_ROOM}</text>
        </Show>
        <Show when={mine()?.status === "connecting"}>
          <text fg={theme.text.muted}>{CONNECTING}</text>
        </Show>
        <Show when={reason()}>
          <text fg={theme.text.muted}>{reason()}</text>
        </Show>
        {people()}
      </box>
    </Show>
  )
}
