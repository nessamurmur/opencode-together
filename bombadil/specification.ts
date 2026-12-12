// Room rules for OpenCode's terminal UI, checked on every screen Bombadil sees while it chats, opens and
// closes the chat panel, opens /room and types into the prompt. `launch.ts` starts the UI as "Bombadil"
// in a fresh session with no model provider.
import { always, eventually, next } from "@antithesishq/bombadil"
import { actions, extract, type State, weighted } from "@antithesishq/bombadil/terminal"

export { exitSuccess, noReplacementChars } from "@antithesishq/bombadil/terminal/defaults"

const ME = "[B] Bombadil (you)"
const CONNECTING = "Connecting to the room…"
const CLEAR = "\u0015"
const ENTER = "\r"
const ESCAPE = "\u001b"
const CHAT = /^\/chat (bmb[a-z0-9]{6})$/
const COMMAND = /^\/(chat|room)( bmb[a-z0-9]{6})?$/

const botSteps = [
  [ME, "/bots"],
  ["Manage bots", ENTER],
  ["No bots yet", "n"],
  ["Bot name", "Scout"],
  ["Scout", ENTER],
  ["One job for Scout", "Check links"],
  ["Check links", ENTER],
  ["▶ Scout", ENTER],
  ["[Chat]", "\t"],
  ["[Routines]", "\t"],
  ["[Computer]", "\t"],
  ["[Reports]", "\t"],
  ["[Chat]", `${ESCAPE}4`],
  ["[Reports]", `${ESCAPE}2`],
  ["[Routines]", `${ESCAPE}3`],
  ["[Computer]", `${ESCAPE}1`],
  ["[Chat]", ESCAPE],
  ["▶ Scout", ESCAPE],
] as const
let botStep = 0

type Screen = {
  botKeys: string | null
  /** The prompt box, with the command list when it is open above it. */
  prompt: string
  /** The line of the prompt box the cursor is on. */
  input: string
  /** The main pane above the prompt box: the agent transcript, and any dialog drawn over it. */
  transcript: string
  /** The sidebar, or the chat panel in its place. */
  side: string
  /** Lines under the sidebar's "Room" heading, or null when it is not drawn or a dialog dims it. */
  room: string[] | null
  /** OpenCode has loaded its config. Keys typed before then are queued and replayed later in one burst. */
  ready: boolean
  dialog: boolean
  /** The chat panel is open. */
  chatOpen: boolean
  tab: string | null
  inChat: boolean
  errorToast: boolean
  crash: string | null
  /** What the action that led to this screen typed. */
  typed: string | null
  /** The prompt shows every key typed so far. */
  settled: boolean
}

// What the prompt will show once the terminal UI has caught up with every key typed so far. The screen trails the
// keys by an action or two, so the next command waits until it shows this. Updated once per screen, in order.
let expected = ""
let pendingTab: string | undefined
const afterKeys = (prompt: string, keys: string) =>
  keys === ENTER ? "" : keys.startsWith(CLEAR) ? keys.slice(CLEAR.length) : keys === ESCAPE ? prompt : prompt + keys

const screen = extract((state): Screen => {
  const rows = Array.from({ length: state.grid.size.rows }, (_, row) =>
    state.grid.row(row).map((cell) => cell.contents),
  )
  const text = (row: string[], from = 0, to = row.length) => row.slice(from, to).join("").trimEnd()
  // The prompt box ends in a "╹▀▀▀" line as wide as the main pane; the sidebar or chat panel is to its right.
  const bottom = rows.findIndex((row) => row[2] === "╹" && row[3] === "▀")
  const width = bottom < 0 ? 0 : rows[bottom].lastIndexOf("▀") + 1
  let top = bottom
  while (top > 0 && rows[top - 1][2] === "┃") top--
  const inPrompt = (row: number) => row >= top && row <= bottom
  const all = rows.map((row) => text(row))
  const dialog = all.some((line) => /\S\s{2,}esc(\s{2,}|$)/.test(line))
  const side = rows.map((row) => text(row, width)).join("\n")
  const prompt =
    bottom < 0
      ? ""
      : rows
          .slice(top, bottom + 1)
          .map((row) => text(row, 0, width))
          .join("\n")
  const cursor = state.cursor.position.row
  const action = state.lastAction
  const typed = action && "TypeText" in action ? action.TypeText : null
  const step = botSteps[botStep]
  if (step && typed === step[1]) botStep++
  const waiting = botSteps[botStep]
  const botKeys = waiting && !all.some((line) => line.includes(waiting[0])) ? "" : (waiting?.[1] ?? null)
  const tab = side.match(/\[(Chat|Summary|Plan|Diff)\]/)?.[1] ?? null
  if (!step && typed?.startsWith(ESCAPE) && typed.length === 2)
    pendingTab = ["Chat", "Summary", "Plan", "Diff"][Number(typed[1]) - 1]
  else if (!step && typed !== null) expected = afterKeys(expected, typed)
  if (tab === pendingTab || !side.includes("Room · ")) pendingTab = undefined
  const input = bottom >= 0 && inPrompt(cursor) ? text(rows[cursor], 3, width).trim() : ""
  return {
    botKeys,
    prompt,
    input,
    transcript: rows
      .slice(1, Math.max(top, 1))
      .map((row) => text(row, 0, width))
      .join("\n"),
    side,
    room: dialog ? null : readRoom(rows, width),
    // launch.ts enables no model provider, and the prompt box says so once the config has loaded.
    ready: prompt.includes("No provider selected"),
    dialog,
    chatOpen: side.includes("Room · "),
    inChat: width > 0 && state.cursor.position.column >= width,
    tab,
    errorToast: hasErrorToast(state),
    crash:
      all.find(
        (line, row) => !inPrompt(row) && /\b(TypeError|ReferenceError|Uncaught|Unhandled|fatal)\b/i.test(line),
      ) ?? null,
    typed,
    settled: !pendingTab && input === expected.trim(),
  }
})

/** The lines under a "Room" heading in the sidebar, each cut where a gap of three spaces starts. */
function readRoom(rows: string[][], from: number): string[] | null {
  const segment = (row: string[], at: number) =>
    row
      .slice(at)
      .join("")
      .split(/\s{3,}/)[0]
      .trimEnd()
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    for (let column = Math.max(from, 1); column < row.length - 3; column++) {
      const heading = segment(row, column)
      const panel = heading.startsWith("Room · ")
      if (row[column - 1] !== " " || (!panel && heading !== "Room")) continue
      const lines: string[] = []
      for (const below of rows.slice(index + 1)) {
        const line = segment(below, column)
        if (panel && !lines.length && (!line || line.startsWith("─") || line.trimStart().startsWith("[Chat]"))) continue
        if (!line || line.startsWith("─")) break
        lines.push(line)
      }
      return lines
    }
  }
  return null
}

/** Toasts sit in the top right; an error toast has a red border. */
function hasErrorToast(state: State): boolean {
  for (let row = 0; row < Math.min(8, state.grid.size.rows); row++)
    for (const [column, cell] of state.grid.row(row).entries()) {
      const colour = cell.style.foregroundColor
      if (column < state.grid.size.columns / 2 || cell.contents !== "┃" || colour === "None" || !("RGB" in colour))
        continue
      const { r, g, b } = colour.RGB
      if (r >= 200 && g <= 140 && b <= 140) return true
    }
  return false
}

const isMember = (line: string) => /^\[\S\] \S/u.test(line)
const meInRoom = () => screen.current.room?.includes(ME) ?? false
/** The chat message in the prompt, about to be sent if the next key is Enter. */
const typedChat = () => CHAT.exec(screen.current.input)?.[1] ?? null
const pressedEnter = () => screen.current.typed === ENTER

const otherTab = () => screen.current.tab !== null && screen.current.tab !== "Chat"

export const botTabsReachable = eventually(() => screen.current.botKeys === null && meInRoom()).within(45, "seconds")

export const botTabShowsOnlyItsEmptyState = always(() => {
  const { side } = screen.current
  if (!side.includes("Routines") && !side.includes("Reports")) return true
  const selected = side.match(/\[(Chat|Routines|Computer|Reports)\]/g)
  const empty = {
    "[Chat]": "No messages yet.",
    "[Routines]": "No routines yet.",
    "[Computer]": "No computer running.",
    "[Reports]": "No reports yet.",
  }
  return (
    side.includes("Scout") &&
    side.includes("Check links") &&
    /Chat\]? +\[?Routines\]? +\[?Computer\]? +\[?Reports/.test(side) &&
    selected?.length === 1 &&
    Object.entries(empty).every(([name, message]) => side.includes(message) === (selected[0] === name)) &&
    !side.includes("Message the room")
  )
})

export const tabsInOrder = always(
  () =>
    !screen.current.chatOpen ||
    screen.current.dialog ||
    (screen.current.tab !== null && /Chat\]? +\[?Summary\]? +\[?Plan\]? +\[?Diff/.test(screen.current.side)),
)
export const selectedTabShowsItsContent = always(() => {
  const { tab, side, dialog } = screen.current
  if (dialog || !otherTab()) return true
  return (
    side.includes(tab === "Summary" ? "Summarize chat" : tab === "Plan" ? "No plan to show" : "No changes to show") &&
    !side.includes("Message the room")
  )
})

// Properties

/** Whenever the room has joined, the local person is in its roster with their initial, name and "(you)". */
export const localPersonAlwaysInRoster = always(() => {
  const room = screen.current.room
  return otherTab() || room === null || room[0] === CONNECTING || room.includes(ME)
})

/** While the room loads it says it is connecting; after that it lists people. It never shows an error instead. */
export const roomShowsConnectingOrPeople = always(() => {
  const room = screen.current.room
  return otherTab() || room === null || (room.length > 0 && (room[0] === CONNECTING || isMember(room[0])))
})

/** Once OpenCode is ready, the room is in the sidebar or the chat panel unless a dialog covers it. */
export const roomAlwaysOnScreen = always(
  () => !screen.current.ready || screen.current.dialog || screen.current.room !== null,
)

/** Starting from nothing, the plugin loads and the local person joins the room. */
export const roomJoinsWithin45Seconds = eventually(meInRoom).within(45, "seconds")

/** Opening the pane and returning to the sidebar must both be reachable. */
export const roomCanClose = eventually(
  () => screen.current.chatOpen && next(eventually(() => !screen.current.chatOpen && meInRoom()).within(45, "seconds")),
).within(60, "seconds")

/** A chat message the local person sends shows in the chat panel. */
export const sentChatShowsInChatPanel = always(() => {
  const text = typedChat()
  return (
    text === null ||
    next(() => !pressedEnter() || eventually(() => screen.current.side.includes(text)).within(10, "seconds"))
  )
})

/**
 * However many people are in the room, an open chat panel still lists the local person and shows where to write
 * (the hint under the messages, or the input that takes its place in a full-screen panel). Needs a short terminal and
 * a crowded room to bite: see OTHERS and ROWS in check.sh.
 */
export const openChatPanelKeepsMeAndInputOnScreen = always(() => {
  const { chatOpen, dialog, room, side } = screen.current
  if (!chatOpen || otherTab() || dialog || room?.[0] === CONNECTING) return true
  return (room?.includes(ME) ?? false) && side.includes("Message the room")
})

/** The run opens the chat panel and sends chat into it, so the chat checks are never met by doing nothing. */
export const chatReachesThePanelWithin60Seconds = eventually(
  () => screen.current.chatOpen && /bmb[a-z0-9]{6}/.test(screen.current.side),
).within(60, "seconds")

/** From the screen after the one where it is sent, chat text is out of the prompt box and never in the transcript. */
export const sentChatStaysOutOfPromptAndTranscript = always(() => {
  const text = typedChat()
  return (
    text === null ||
    next(
      () =>
        !pressedEnter() ||
        next(always(() => !screen.current.prompt.includes(text) && !screen.current.transcript.includes(text))),
    )
  )
})

/** launch.ts seeds the transcript with a shell line. Seeing it proves the check above reads the transcript. */
export const seededTranscriptLineShows = eventually(() =>
  screen.current.transcript.includes("seeded transcript line"),
).within(45, "seconds")

/** No error toast and no crash text anywhere outside the prompt box. */
export const noErrorOrCrashScreen = always(() => !screen.current.errorToast && screen.current.crash === null)

// Actions. Each command is typed in one action and sent with Enter in a later one, once the screen shows it:
// the terminal UI can take Enter before keys typed just ahead of it. Until the screen catches up, Bombadil waits.

const typing = () =>
  !otherTab() && !screen.current.inChat && screen.current.ready && screen.current.settled && !screen.current.dialog
const type = (pattern: string) => actions(() => [{ TypeText: { Regexp: pattern } }])

export const visitBot = actions(() => [{ TypeText: { Regexp: screen.current.botKeys ?? "" } }]).when(
  () => screen.current.botKeys !== null,
)
export const explore = weighted([
  [2, type(`${ESCAPE}[234]`).when(() => typing() && !expected && screen.current.tab === "Chat" && meInRoom())],
  [8, type(`${ESCAPE}1`).when(() => otherTab() && !pendingTab)],
  [4, type(ESCAPE).when(() => screen.current.tab === "Chat" && screen.current.inChat)],
  [4, type(`${CLEAR}/chat bmb[a-z0-9]{6}`).when(() => typing() && screen.current.chatOpen && meInRoom())],
  [2, type(`${CLEAR}/chat `).when(typing)],
  [1, type(`${CLEAR}/room `).when(typing)],
  [2, type("[a-zA-Z0-9 .,']{1,12}").when(() => typing() && expected.length < 40)],
  [1, type(CLEAR).when(typing)],
  // The panel shows chat only while it is open, so a message is only sent into an open panel.
  [
    8,
    type(ENTER).when(
      () => typing() && COMMAND.test(screen.current.input) && (typedChat() === null || screen.current.chatOpen),
    ),
  ],
  [3, type(ESCAPE).when(() => screen.current.ready && screen.current.dialog)],
  [1, type("").when(() => !screen.current.ready || !screen.current.settled)],
]).when(() => screen.current.botKeys === null)
