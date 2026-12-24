const theme = document.getElementById("theme")
const system = matchMedia("(prefers-color-scheme: dark)")

function showTheme() {
  const choice = document.documentElement.dataset.theme
  const dark = choice ? choice === "dark" : system.matches
  theme.setAttribute("aria-pressed", String(dark))
  theme.title = dark ? "Switch to light mode" : "Switch to dark mode"
}

showTheme()
system.addEventListener("change", showTheme)
theme.hidden = false
theme.addEventListener("click", () => {
  const choice = theme.getAttribute("aria-pressed") === "true" ? "light" : "dark"
  document.documentElement.dataset.theme = choice
  showTheme()
  try {
    localStorage.setItem("together-theme", choice)
  } catch {
    // The choice still works for this page.
  }
})

const menu = document.getElementById("menu")
const navigation = document.getElementById("navigation")
menu.hidden = false
menu.addEventListener("click", () => {
  menu.setAttribute("aria-expanded", String(menu.getAttribute("aria-expanded") !== "true"))
})
navigation.addEventListener("click", () => menu.setAttribute("aria-expanded", "false"))
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    menu.setAttribute("aria-expanded", "false")
    menu.focus()
  }
})

// An invite uses the fragment for private pairing data. Keep it in the
// address bar when navigating this page. Never put it in the document.
const hasInvite = () => /^#https?:\/\//.test(location.hash)
function checkFragment() {
  const invite = hasInvite()
  document.querySelector(".invite-note").hidden = !invite
  if (invite || !location.hash) return
  const target = document.getElementById(location.hash.slice(1))
  if (target instanceof HTMLDetailsElement) target.open = true
}

checkFragment()
window.addEventListener("hashchange", checkFragment)
document.addEventListener("click", (event) => {
  if (!hasInvite() || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const link = event.target.closest('a[href^="#"]')
  if (!link) return
  const target = document.getElementById(link.hash.slice(1))
  if (!target) return
  event.preventDefault()
  target.tabIndex = -1
  target.focus({ preventScroll: true })
  target.scrollIntoView()
})

const video = document.querySelector(".player video")
const play = document.querySelector(".player button")
video.controls = false
play.hidden = false
play.addEventListener("click", () => {
  play.hidden = true
  video.controls = true
  // Some browsers ignore the default track until native controls are shown.
  // Set it only on the first play so later caption choices stick.
  const captions = video.querySelector("track[default]")?.track
  if (captions) captions.mode = "showing"
  video.focus({ preventScroll: true })
  video.play().catch(() => {
    // Leave the browser controls available if playback needs another gesture.
    video.focus({ preventScroll: true })
  })
})

const copy = document.querySelector(".command button")
const label = copy.querySelector("span")
const command = document.querySelector(".command code")
let reset
copy.hidden = false
copy.addEventListener("click", async () => {
  clearTimeout(reset)
  try {
    await navigator.clipboard.writeText(command.textContent)
    label.textContent = "Copied!"
  } catch {
    const range = document.createRange()
    range.selectNodeContents(command)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    label.textContent = "Copy manually"
  }
  reset = setTimeout(() => {
    label.textContent = "Copy"
  }, 3000)
})
