function destination(fragment) {
  const fields =
    /^(https?:\/\/(\[[\da-f:]+\]|[a-z\d.-]+):[1-9]\d{0,4})\/auth\/connect\/[\w-]{21}[AQgw]\?session=ses_[\w-]+&check=([a-f\d]+)$/.exec(
      fragment,
    )
  if (!fields) return
  const [, server, host, check] = fields
  if (!URL.canParse(server) || new URL(server).hostname !== host) return
  if (!host.startsWith("[") && host.split(".").some((label) => !/^[a-z\d]([a-z\d-]{0,61}[a-z\d])?$/.test(label))) return
  let hash = 0x811c9dc5
  for (const char of fragment.split("&")[0]) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193)
  if ((hash >>> 0).toString(16) === check) return server
}

const fragment = location.hash.slice(1)
const server = destination(fragment)
const status = document.querySelector('[role="status"]')
window.addEventListener("hashchange", () => location.reload())
if (server) {
  document.querySelector("#server").textContent = server
  document.querySelector("#warning").hidden = !server.startsWith("http:")
  document.querySelector("#invite").hidden = false
  status.textContent = "Confirm the server address in Desktop to join."
  document.querySelector("button").onclick = async () => {
    try {
      await navigator.clipboard.writeText(fragment)
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(fragment))
      const id = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
      status.textContent =
        "Invite copied. Allow Desktop to open, then confirm the server address. If Desktop doesn’t open, follow the download or paste steps below."
      location.href = `opencode://together/join/${id}`
    } catch {
      status.textContent = "Copy everything after the first # in the invite, then paste it into Desktop as shown below."
    }
  }
} else {
  status.textContent = "This invite is missing or damaged. Ask the host for a new link."
}
