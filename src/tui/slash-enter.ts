// Pure decision logic for running exact room slash commands that accept arguments on the first Enter press.

export type SlashCommand = {
  readonly id: string
  readonly name: string
}

export type SlashCommandSource = {
  readonly id?: string
  readonly slash?: {
    readonly name: string
    readonly aliases?: readonly string[]
    readonly arguments?: true
  }
}

export type PromptTraits = {
  readonly capture?: readonly string[]
  readonly status?: string
  readonly role?: string
}

export type SlashEnterState = {
  readonly text: string
  readonly beforeCursor?: string
  readonly traits?: PromptTraits
}

export type SlashEnterAction = {
  readonly id: string
  readonly input: string
}

const SLASH_COMMAND = /^\/([^\s]+)(?:\s+([\s\S]*))?$/
const AT_MENTION = /(?:^|\s)@\S*$/

/** Collect exact slash names and aliases for commands registered with arguments enabled. */
export function slashArgumentCommands(commands: readonly SlashCommandSource[]): readonly SlashCommand[] {
  const out: SlashCommand[] = []
  for (const command of commands) {
    if (!command.id || !command.slash?.arguments) continue
    out.push({ id: command.id, name: command.slash.name })
    for (const alias of command.slash.aliases ?? []) out.push({ id: command.id, name: alias })
  }
  return out
}

/**
 * Return the room slash command to run on Enter in the OpenCode prompt, or undefined to let OpenCode handle the
 * keystroke normally (partial prefixes, non-room commands, shell mode, and active @-mention completions).
 */
export function slashEnter(state: SlashEnterState, commands: readonly SlashCommand[]): SlashEnterAction | undefined {
  const { traits } = state
  if (traits?.role !== "prompt" || traits.status === "SHELL") return undefined

  const match = SLASH_COMMAND.exec(state.text)
  if (!match) return undefined

  const [, name, rawInput] = match
  const command = commands.find((entry) => entry.name === name)
  if (!command) return undefined

  const autocomplete = Boolean(traits.capture?.includes("submit"))
  if (autocomplete && rawInput !== undefined && AT_MENTION.test(state.beforeCursor ?? state.text)) return undefined
  return { id: command.id, input: rawInput ?? "" }
}
