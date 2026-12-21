import type { Plugin } from "@opencode/plugin/tui"
import type { Renderable } from "@opentui/core"
import { type Accessor, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { addressee, focusOf, labels, nameWarning } from "./aim.ts"
import { accent, muted } from "./shared.ts"
import { type PromptTraits, type SlashCommand, slashEnter } from "./slash-enter.ts"
import type { View } from "./view.ts"

type Field = Renderable & {
  readonly plainText: string
  readonly cursorOffset?: number
  getTextRange?(startOffset: number, endOffset: number): string
  readonly traits?: PromptTraits
  readonly extmarks?: { getVirtual(): readonly { readonly data?: unknown }[] }
  getClipboardText?: (text: string) => string
}
// OpenCode shows a long paste as "[Pasted ~3 lines]" and expands it again in getClipboardText.
const draft = (prompt: Field) => prompt.getClipboardText?.(prompt.plainText) ?? prompt.plainText
// Files, images and skills stay placeholders in the draft, and so does a paste on a host that cannot expand it.
const placeholders = (prompt: Field) =>
  !!prompt.extmarks
    ?.getVirtual()
    .some(({ data }) => !prompt.getClipboardText || !(typeof data === "object" && data && "pasted" in data))

const promptField = (node: Renderable | null | undefined): Field | undefined =>
  node && "plainText" in node && typeof node.plainText === "string" ? (node as Field) : undefined

/**
 * Runs exact room slash commands that accept arguments on the first Enter press in the OpenCode prompt, including
 * while autocomplete is open or opening in a fast key burst. Partial prefixes, non-room commands, shell mode, and
 * active @-mention completions fall through to OpenCode.
 */
export function registerSlashEnter(ctx: Plugin.Context, commands: readonly SlashCommand[]) {
  ctx.keymap.layer(() => ({
    mode: "global",
    priority: 20,
    commands: [
      {
        bind: "return",
        run: () => {
          const prompt = promptField(ctx.renderer.currentFocusedRenderable)
          if (!prompt) return false
          // cursorOffset counts display cells, so read the prefix in cells rather than slicing UTF-16 text.
          const beforeCursor =
            typeof prompt.cursorOffset !== "number"
              ? undefined
              : prompt.getTextRange
                ? prompt.getTextRange(0, prompt.cursorOffset)
                : prompt.plainText.slice(0, prompt.cursorOffset)
          const action = slashEnter({ text: draft(prompt), beforeCursor, traits: prompt.traits }, commands)
          if (!action) return false
          // While command autocomplete is open, its own prompt.clear removes only the text up to the cursor.
          // Hiding autocomplete first lets prompt.clear empty the whole prompt.
          ctx.keymap.dispatch("prompt.autocomplete.hide")
          ctx.keymap.dispatch("prompt.clear")
          ctx.keymap.dispatch(action.id, action.input)
        },
      },
    ],
  }))
}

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
      const focusedPrompt = () => {
        const node = ctx.renderer.currentFocusedRenderable
        return node && focusOf(node) === "agent" && "plainText" in node ? (node as Field) : undefined
      }
      // The prompt reports neither focus nor edits to plugins, and every keystroke draws a frame.
      const read = () => {
        const prompt = focusedPrompt()
        setField(prompt)
        setText(prompt ? draft(prompt) : "")
      }
      read()
      ctx.renderer.on("frame", read)
      onCleanup(() => ctx.renderer.off("frame", read))

      const room = createMemo(() => {
        const v = view()
        return v.status !== "idle" && v.room === input.sessionID ? v : undefined
      })
      const nameIn = (typed: string) => {
        const v = room()
        return v?.status === "joined" && typed !== allowed() ? addressee(typed, v.members, v.me) : undefined
      }
      const name = () => nameIn(text())

      const choose = async (who: string, prompt: Field) => {
        const session = input.sessionID
        const typed = draft(prompt)
        // The room would get the placeholder, not the part.
        const parts = placeholders(prompt)
        const choice = await ctx.ui.dialog.select({
          title: `This goes to the agent, not ${who}`,
          options: [
            ...(parts ? [] : [{ title: "Send to the room instead", value: "room" }]),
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
          if (choice !== "room" || !(await send(typed.trim()))) return
          // prompt.clear empties whichever prompt has focus, and you can keep typing while the room answers.
          if (input.sessionID === session && focusedPrompt() === prompt && draft(prompt) === typed)
            ctx.keymap.dispatch("prompt.clear")
        })
        ctx.renderer.requestRender()
      }
      // Always on in a room: the last key and Enter can arrive in one burst, before a frame shows the new text.
      ctx.keymap.layer(() => ({
        enabled: room()?.status === "joined",
        target: field,
        priority: 10,
        commands: [
          {
            bind: "return",
            run: () => {
              const prompt = focusedPrompt()
              const who = prompt && nameIn(draft(prompt))
              if (!prompt || !who) return false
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
