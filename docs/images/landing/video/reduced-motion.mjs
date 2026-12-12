import assert from "node:assert/strict"
import { chromium } from "playwright-core"

const browser = await chromium.launch({ channel: "chrome", args: ["--allow-file-access-from-files"] })
try {
  const page = await browser.newPage({ reducedMotion: "reduce" })
  await page.goto(new URL("../../../../site/index.html", import.meta.url).href)
  const video = page.locator(".walkthrough video")
  assert(await video.isVisible(), "Reduced motion hides the captioned player")
  assert(await video.evaluate((v) => v.poster && v.paused && !v.autoplay))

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
  console.log("PASS reduced-motion: paused poster, then English captions on Play")
} finally {
  await browser.close()
}
