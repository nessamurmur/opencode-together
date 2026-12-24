import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { chromium } from "playwright-core"

const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: "chrome" }),
  args: ["--allow-file-access-from-files"],
})
try {
  const page = await browser.newPage({ reducedMotion: "reduce" })
  await page.goto(process.env.SITE_URL || new URL("../../../../site/index.html", import.meta.url).href)
  const video = page.locator(".walkthrough video")
  assert(await video.isVisible(), "Reduced motion hides the captioned player")
  assert(await video.evaluate((v) => v.poster && v.paused && !v.autoplay))

  // An unsupported colour function must not hide the keyboard outline.
  await page.keyboard.press("Tab")
  const outline = await page.locator(".skip").evaluate((link) => {
    link.style.setProperty("--focus", "unsupported(black)")
    const style = getComputedStyle(link)
    const result = [style.outlineStyle, style.outlineWidth, style.outlineOffset]
    link.style.removeProperty("--focus")
    return result
  })
  assert.deepEqual(outline, ["solid", "3px", "2px"], "Keyboard focus needs a visible fallback")

  await page.getByRole("button", { name: /Play walkthrough/ }).press("Space")
  await page.waitForFunction(() => {
    const video = document.querySelector(".walkthrough video")
    const track = video.textTracks[0]
    return (
      video.controls &&
      !video.paused &&
      track.kind === "captions" &&
      track.language === "en" &&
      track.mode === "showing" &&
      track.activeCues.length > 0
    )
  })
  const spoken = readFileSync(new URL("script.md", import.meta.url), "utf8")
    .split("## Narration (exact)")[1]
    .trim()
  const captions = await video.evaluate((v) => Array.from(v.textTracks[0].cues, (cue) => cue.text).join(" "))
  const transcript = await page.locator("#description p:not(:has(em))").allTextContents()
  const normalize = (s) => s.replace(/[“”]/g, '"').replace(/’/g, "'").replace(/\s+/g, " ").trim()
  assert.equal(normalize(captions), normalize(spoken), "Captions differ from the narration")
  assert.equal(normalize(transcript.join(" ")), normalize(spoken), "Transcript differs from the narration")
  console.log(
    "PASS reduced-motion: paused poster, then English captions on Play. Transcript and captions match the script.",
  )
} finally {
  await browser.close()
}
