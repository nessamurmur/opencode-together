import type { Plugin } from "@opencode/plugin/tui"
import type { Renderable } from "@opentui/core"
import { type Accessor, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { addressee, focusOf, labels, nameWarning } from "./aim.ts"
import { accent, muted } from "./shared.ts"
import type { View } from "./view.ts"

type Field = Renderable & { readonly plainText: string }

/**
 * Labels the agent prompt while its session is in a room, says where Enter goes, and stops a prompt that opens with a
 * roommate's name until you choose the room or the agent. OpenCode owns the prompt, so this reads its focus and text
 * from the renderer and only adds a keymap layer on top; it never changes the prompt itself.
 */
export function registerPrompt(ctx: Plugin.Context, view: Accessor<View>, send: (text: string) => Promise<boolean>) {
  ctx.ui.slot({
    append: "session.composer.top",
    render: (input) => {
      const [field, setField] = createSignal<Field>()
      const [text, setText] = createSignal("")
      const [allowed, allow] = createSignal<string>()
      // The prompt reports neither focus nor edits to plugins, and every keystroke draws a frame.
      const read = () => {
        const node = ctx.renderer.currentFocusedRenderable
        const prompt = node && focusOf(node) === "agent" && "plainText" in node ? (node as Field) : undefined
        setField(prompt)
        setText(prompt?.plainText ?? "")
      }
      read()
      ctx.renderer.on("frame", read)
      onCleanup(() => ctx.renderer.off("frame", read))

      const room = createMemo(() => {
        const v = view()
        return v.status !== "idle" && v.room === input.sessionID ? v : undefined
      })
      const name = createMemo(() => {
        const v = room()
        return v?.status === "joined" && text() !== allowed() ? addressee(text(), v.members, v.me) : undefined
      })

      const choose = async (who: string, prompt: Field) => {
        const typed = prompt.plainText
        const choice = await ctx.ui.dialog.select({
          title: `This goes to the agent, not ${who}`,
          options: [
            { title: "Send to the room instead", value: "room" },
            { title: "Send to the agent anyway", value: "agent" },
            { title: "Keep editing", value: "edit" },
          ],
        })
        // The dialog hands focus back to the prompt on the next frame, and prompt commands need it.
        ctx.renderer.once("frame", async () => {
          if (choice === "agent") {
            allow(typed)
            ctx.keymap.dispatch("prompt.submit")
          }
          if (choice === "room" && (await send(typed.trim()))) ctx.keymap.dispatch("prompt.clear")
        })
        ctx.renderer.requestRender()
      }
      ctx.keymap.layer(() => ({
        enabled: !!name(),
        target: field,
        priority: 10,
        commands: [
          {
            bind: "return",
            run: () => {
              const who = name()
              const prompt = field()
              if (!who || !prompt) return false
              void choose(who, prompt)
            },
          },
        ],
      }))

      const focused = () => !!field()
      return (
        <Show when={room()}>
          <box flexShrink={0}>
            <Show when={name()}>
              <text fg={accent(ctx)} wrapMode="word" content={nameWarning(name() ?? "")} />
            </Show>
            <text fg={focused() ? accent(ctx) : muted(ctx)} wrapMode="word">
              <b>{labels(focused() ? "agent" : "elsewhere").agent}</b>
            </text>
          </box>
        </Show>
      )
    },
  })
}
