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
  | { readonly kind: "line"; readonly line: string; readonly summary: string; readonly message: string }
  | { readonly kind: "refused" | "lan"; readonly message: string }

export const LAN_WARNING = "This LAN uses plain HTTP. Anyone who reads the code can gain full server access."
export const REFUSED = "Use a Tailscale address, a trusted LAN, or an HTTPS proxy to invite someone."
export const BAD_PUBLIC_URL =
  "OPENCODE_TOGETHER_PUBLIC_URL must be an HTTP or HTTPS origin without credentials, a path, a query or a fragment."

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
  if (!insecure && classify(origin) === "private" && !isTailnet(origin))
    return { kind: "lan", message: `${LAN_WARNING} If you trust this network, run /invite --insecure.` }

  const line = inviteLink({ origin, code, sessionID })
  if (!line) return { kind: "refused", message: "Invalid pairing code or session ID. Request a new invite." }
  const minutes = Math.max(1, Math.round(expiresInSeconds / 60))
  const scope = local ? " This link works only on this machine." : ""
  const summary = `Share privately. This link works once within ${minutes} minutes. The guest gets full server access, including files and commands.${scope}`
  return { kind: "line", line, summary, message: `${summary}\n\n${line}` }
}
