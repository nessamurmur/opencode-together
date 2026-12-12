export type InviteLink = { origin: string; code: string; sessionID: string }

const SITE = "https://nessamurmur.github.io/opencode-together/"
const LEGACY_PAGE = `${SITE}#`
export const INVITE_PAGE = `${SITE}join/#`

export function inviteOrigin(url: string): string | undefined {
  const host = /^https?:\/\/(\[[\da-f:.]+\]|[a-z\d.-]+)(?::[1-9]\d{0,4})?\/?$/i.exec(url)?.[1]
  if (!host || !URL.canParse(url)) return
  if (!host.startsWith("[") && host.split(".").some((label) => !/^[a-z\d]([a-z\d-]{0,61}[a-z\d])?$/i.test(label)))
    return
  const { hostname, protocol, port } = new URL(url)
  // URL rewrites short, octal and hexadecimal IP addresses.
  if (!host.startsWith("[") && hostname !== host.toLowerCase()) return
  return `${protocol}//${hostname}:${port || (protocol === "https:" ? "443" : "80")}`
}

// FNV-1a catches copying errors. Only the server can verify and consume a code.
function checksum(text: string) {
  let hash = 0x811c9dc5
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193)
  return (hash >>> 0).toString(16)
}

export function inviteLink({ origin, code, sessionID }: InviteLink): string | undefined {
  const server = inviteOrigin(origin)
  if (!server || !/^ses_[\w-]+$/.test(sessionID)) return
  // OpenCode encodes 16 bytes as unpadded base64url. Only two bits remain in the last character.
  if (!/^[\w-]{21}[AQgw]$/.test(code)) return
  // Desktop accepts the whole fragment in its Pairing link field.
  const pairing = `${server}/auth/connect/${code}?session=${sessionID}`
  return `${INVITE_PAGE}${pairing}&check=${checksum(pairing)}`
}

export function parseInvite(link: string): InviteLink | undefined {
  const page = link.startsWith(LEGACY_PAGE) ? LEGACY_PAGE : INVITE_PAGE
  if (!link.startsWith(page)) return
  const fragment = link.slice(page.length)
  const fields = /^([^?#]+)\/auth\/connect\/([^?]+)\?session=([^&]+)&check=[a-f0-9]+$/.exec(fragment)
  if (!fields) return
  const [, origin, code, sessionID] = fields
  const invite = { origin, code, sessionID }
  return inviteLink(invite) === INVITE_PAGE + fragment ? invite : undefined
}
