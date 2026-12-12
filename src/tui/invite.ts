import { type Address, classify } from "./address.ts"

// The one shell line a host pastes to a teammate. It holds a one-time pairing link, never a token: the
// teammate's shell trades the link for a session token and hands it to OpenCode in OPENCODE_PASSWORD.

export type InviteInput = {
  /** The server's own URLs, from `server.info()`. */
  readonly urls: readonly string[]
  /** The address people should use instead, such as an https reverse proxy's, from `OPENCODE_TOGETHER_PUBLIC_URL`. */
  readonly publicUrl?: string
  /** A one-time pairing code, from `server.pair()`. */
  readonly code: string
  readonly expiresInSeconds: number
  /** The room to open on arrival. */
  readonly sessionID?: string
  /** The host ran `/invite --insecure`: plain HTTP on a public or unknown address is allowed. */
  readonly insecure?: boolean
}

/** Only an invite of kind `line` has a line to send. */
export type Invite =
  | { readonly kind: "line"; readonly line: string; readonly message: string }
  | { readonly kind: "refused"; readonly message: string }

const SAFE: ReadonlySet<Address> = new Set(["private", "https"])

// Three lines: what happened, how to fix it, the override. The dialog keeps single newlines as line breaks.
export const REFUSED = [
  "No invite made. This server is on plain HTTP at an address that isn't known to be private, so the token could cross the internet unencrypted.",
  "To fix it, put the server behind https or on a private network such as Tailscale, then run /invite again.",
  "To invite over plain HTTP anyway, run /invite --insecure.",
].join("\n")

// Three lines, like REFUSED. It never echoes the setting's value.
export const BAD_PUBLIC_URL = [
  "No invite made. OPENCODE_TOGETHER_PUBLIC_URL isn't a usable address.",
  "It must be only an http or https scheme, a host and an optional port, such as https://opencode.example.com, with no user name, password, path, query or #fragment.",
  "Fix it and restart OpenCode, or unset it to invite to this server's own address.",
].join("\n")

// A scheme, then a host and an optional port with nothing after them but one slash. No `@`, so no credentials.
const ORIGIN_ONLY = /^https?:\/\/[^/?#@\\\s]+\/?$/i

/** Quotes one word for a POSIX shell. */
const shellQuote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

export function invite({ publicUrl, ...input }: InviteInput): Invite {
  const wanted = publicUrl?.trim()
  if (!wanted) return fromUrls(input)
  // Braces in a host are curl's URL-globbing syntax: curl would stop before redeeming the invite.
  if (!ORIGIN_ONLY.test(wanted) || !URL.canParse(wanted) || /[{}]/.test(new URL(wanted).hostname))
    return { kind: "refused", message: BAD_PUBLIC_URL }
  // The public URL stands in for the server's own, so it goes through the same checks and never mixes with them.
  return fromUrls({ ...input, urls: [wanted] })
}

function fromUrls({ urls, code, expiresInSeconds, sessionID, insecure }: Omit<InviteInput, "publicUrl">): Invite {
  const reachable = urls.filter((url) => classify(url) !== "loopback")
  // Safe addresses first. The rest only with the override, public ones before those we cannot vouch for.
  const safe = reachable.filter((url) => SAFE.has(classify(url)))
  const rest = reachable.filter((url) => !SAFE.has(classify(url)))
  const usable = insecure
    ? [
        ...safe,
        ...rest.filter((url) => classify(url) === "public"),
        ...rest.filter((url) => classify(url) !== "public"),
      ]
    : safe
  const base = (reachable.length === 0 ? urls[0] : usable[0])?.replace(/\/+$/, "")
  if (!base)
    return { kind: "refused", message: urls.length === 0 ? "This server has no address to invite to." : REFUSED }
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
    usable.length > 1
      ? `If your teammate cannot reach ${base}, replace it in both places with one of: ${usable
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
  return { kind: "line", line, message }
}
