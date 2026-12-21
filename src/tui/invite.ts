import { inviteLink, inviteOrigin } from "../invite-link.ts"
import { classify, isTailnet } from "./address.ts"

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
  readonly insecure?: boolean
}

export type Invite =
  | {
      readonly kind: "line"
      readonly line: string
      readonly terminal: string
      readonly summary: string
      readonly message: string
    }
  | { readonly kind: "refused" | "lan"; readonly message: string }

export const LAN_WARNING = "Plain HTTP can expose full server access. Only use your tailnet or a trusted LAN."
export const REFUSED = "Use a Tailscale address, a trusted LAN, or an HTTPS proxy to invite someone."
export const BAD_PUBLIC_URL = "Use an HTTP or HTTPS server address without credentials, a path, a query or a fragment."
export const COPY_REQUESTED = "Asked your terminal to copy the link. If pasting gives nothing, copy the link below."
export const COPY_UNAVAILABLE = "Automatic copying is not available in this terminal. Copy the link below."
export const INVITE_LINK_START = "--- invite link ---"
export const INVITE_LINK_END = "--- end invite link ---"

export function copyFeedback(requested: boolean): string {
  return requested ? COPY_REQUESTED : COPY_UNAVAILABLE
}

export function formatInviteLink(line: string): string {
  return `${INVITE_LINK_START}\n${line}\n${INVITE_LINK_END}`
}

export function formatInviteMessage(
  made: Pick<Extract<Invite, { readonly kind: "line" }>, "summary" | "line" | "terminal">,
  copyNote?: string,
): string {
  const head = copyNote ? `${made.summary}\n\n${copyNote}` : made.summary
  return `${head}\n\nDesktop link\n${formatInviteLink(made.line)}\n\nTerminal (copy as one line)\n${made.terminal}`
}

export function invite({ urls, publicUrl, code, expiresInSeconds, sessionID, insecure }: InviteInput): Invite {
  if (!sessionID) return { kind: "refused", message: "Open a session before you invite someone." }
  const wanted = publicUrl?.trim()
  const origins = (wanted ? [wanted] : urls).map(inviteOrigin).filter((url) => url !== undefined)
  if (wanted && !origins.length) return { kind: "refused", message: BAD_PUBLIC_URL }

  const local = origins.every((url) => classify(url) === "loopback")
  const origin = local
    ? origins[0]
    : (origins.find(isTailnet) ??
      origins.find((url) => classify(url) === "https") ??
      origins.find((url) => classify(url) === "private"))
  if (!origin) return { kind: "refused", message: REFUSED }
  if (!insecure && classify(origin) === "private") return { kind: "lan", message: LAN_WARNING }

  const line = inviteLink({ origin, code, sessionID })
  if (!line) return { kind: "refused", message: "Invalid pairing code or session ID. Request a new invite." }
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60))
  const scope = local ? " This link works only on this machine." : ""
  const summary = `Share privately. This link works once within ${minutes} minutes. The guest gets full server access, including files and commands.${scope}`
  // The fragment is the pairing URL. Keep its reply in a subshell and check curl even when jq accepts empty input.
  const terminal = [
    `(link='${line}'; t=$(curl -qgfsS -H 'Accept: application/json' "\${link#*#}") &&`,
    `t=$(printf '%s' "$t" | jq -er '.token | strings') && [ -n "$t" ] ||`,
    `{ echo 'Pairing failed. Check curl and jq and ask for a new invite.' >&2; exit 1; };`,
    `OPENCODE_PASSWORD="$t" opencode --server '${origin}' --session '${sessionID}')`,
  ].join(" ")
  const message = formatInviteMessage({ summary, line, terminal })
  return { kind: "line", line, terminal, summary, message }
}
