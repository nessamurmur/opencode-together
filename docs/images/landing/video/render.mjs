import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { chromium } from "playwright-core"

const script = readFileSync("script.md", "utf8")
const beats = [...script.matchAll(/^\| \d+ +\| (\d+):([\d.]+) \| ([^|]+)\|/gm)]
const starts = beats.map(([, minutes, seconds]) => minutes * 60 + Number(seconds))
if (beats.map((row) => row[3].trim()).join(" ") !== script.split("## Narration (exact)")[1].trim()) {
  throw Error("Narration differs from the beats")
}
const fps = 30
const duration = 59
mkdirSync("out", { recursive: true })
const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: "chrome" }),
  args: ["--allow-file-access-from-files"],
})
try {
  const page = await browser.newPage({ colorScheme: "dark" })
  await page.goto(process.env.SCENE_URL || pathToFileURL("scene.html").href)
  await page.evaluate(() => Promise.all(Array.from(document.images, (img) => img.decode())))
  await page.evaluate(async () => {
    await Promise.all([document.fonts.load('600 16px "Inter Tight"'), document.fonts.load('16px "IBM Plex Mono"')])
  })
  const frame = async (time) => {
    const url = await page.evaluate(([t, cues]) => window.picture(t, cues), [time, starts])
    return Buffer.from(url.split(",")[1], "base64")
  }
  const samples = process.argv.slice(2)
  if (samples.length) {
    for (const time of samples) writeFileSync(`out/${time}.jpg`, await frame(Number(time)))
  } else {
    const input = `-y -loglevel error -f image2pipe -framerate ${fps} -vcodec mjpeg -i -`
    const color = "-vf scale=in_range=pc:out_range=tv:out_color_matrix=bt709 -colorspace bt709 -color_range tv"
    const codec = "-an -c:v libx264 -pix_fmt yuv420p -crf 14 -preset veryfast -movflags +faststart"
    const encoder = spawn("ffmpeg", `${input} ${color} ${codec} out/silent.mp4`.split(" "), {
      stdio: ["pipe", "inherit", "inherit"],
    })
    const done = once(encoder, "close")
    for (let i = 0; i < fps * duration; i++) {
      if (i % (fps * 6) === 0) console.log(`Rendering ${i / fps}s / ${duration}s`)
      if (!encoder.stdin.write(await frame(i / fps))) await once(encoder.stdin, "drain")
    }
    encoder.stdin.end()
    if ((await done)[0] !== 0) throw Error("Picture encode failed")
  }
} finally {
  await browser.close()
}
