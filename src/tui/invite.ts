// The one shell line a host pastes to a teammate. It holds a one-time pairing link, never a token: the
// teammate's shell trades the link for a session token and hands it to OpenCode in OPENCODE_PASSWORD.

export type InviteInput = {
  /** The server's own URLs, from `server.info()`. */
  readonly urls: readonly string[]
  /** A one-time pairing code, from `server.pair()`. */
  readonly code: string
  readonly expiresInSeconds: number
  /** The room to open on arrival. */
  readonly sessionID?: string
}

type Invite = {
  readonly line: string
  readonly message: string
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])
const isLoopback = (url: string) => LOOPBACK.has(new URL(url).hostname)

/** Quotes one word for a POSIX shell. */
const shellQuote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

export function invite({ urls, code, expiresInSeconds, sessionID }: InviteInput): Invite | undefined {
  const reachable = urls.filter((url) => !isLoopback(url))
  const base = (reachable[0] ?? urls[0])?.replace(/\/+$/, "")
  if (!base) return undefined
  const link = `${new URL(base).origin}/auth/connect/${encodeURIComponent(code)}`
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60))
  const failed = `Could not use this invite. It works once, within ${minutes} minutes, and needs curl and jq. Ask the host for a new one.`
  const open = ["opencode", "--server", shellQuote(base), ...(sessionID ? ["--session", shellQuote(sessionID)] : [])]
  // A subshell keeps the token out of the teammate's own shell; only OpenCode's environment gets it. curl's
  // status is checked on its own because jq 1.6 accepts empty input.
  const line =
    `(t=$(curl -fsS -H 'accept: application/json' ${shellQuote(link)}) && t=$(printf '%s' "$t" | jq -er .token)` +
    ` || { echo ${shellQuote(failed)} >&2; exit 1; }; OPENCODE_PASSWORD="$t" ${open.join(" ")})`
  const notes = [
    reachable.length === 0
      ? "This server only listens on this machine, so the line works here and nowhere else. To invite someone on another machine, restart it with `opencode serve --hostname <an address they can reach>`."
      : undefined,
    reachable.length > 1
      ? `If your teammate cannot reach ${base}, replace it in both places with one of: ${reachable
          .slice(1)
          .map((url) => url.replace(/\/+$/, ""))
          .join(", ")}.`
      : undefined,
    reachable.length > 0 && new URL(base).protocol === "http:"
      ? "This address uses plain HTTP, so the token the line fetches crosses the network unencrypted. Use it over a VPN or a network you trust."
      : undefined,
  ].filter((note) => note !== undefined)
  const message = [
    `Send this line to one teammate. It works once, within the next ${minutes} minutes, and opens ${sessionID ? "this room" : "this server"} with no password.`,
    line,
    "Anyone who joins this way has the same full access to this server as you: they can read and change files, run commands and prompt the agent. Only send it to someone you trust.",
    "Your teammate needs curl, jq, and OpenCode with this plugin in their plugins folder.",
    ...notes,
  ].join("\n\n")
  return { line, message }
}
