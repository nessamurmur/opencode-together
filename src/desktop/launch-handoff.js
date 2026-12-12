function stamp(time) {
  return new Date(time).toISOString().slice(0, 19).replace(/[-:]/g, "")
}

export function launchLink(app, pattern) {
  const now = Date.now()
  const created = now - Math.ceil(process.uptime() * 1000)
  if (now - created > 60_000) return
  const argument = process.argv.find((arg) => pattern.test(arg))
  if (argument) return argument

  // Desktop 2.5.1 records early macOS open-url events before it starts main plugins.
  const fs = require("node:fs")
  const { join } = require("node:path")
  const { Buffer } = require("node:buffer")
  try {
    const logs = join(app.getPath("userData"), "logs")
    const first = stamp(created)
    const last = stamp(now)
    const run = fs
      .readdirSync(logs)
      .sort()
      .findLast((name) => /^\d{8}T\d{6}$/.test(name) && name >= first && name <= last)
    if (!run) return

    const bytes = Buffer.alloc(64 * 1024)
    const fd = fs.openSync(join(logs, run, "main.log"), "r")
    let text
    try {
      text = bytes.toString("utf8", 0, fs.readSync(fd, bytes))
    } finally {
      fs.closeSync(fd)
    }

    const records = text
      .split(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}\] /m)
      .slice(1)
      .map((line) => line.match(/^\[info\] +\(main\) +([\s\S]*)/)?.[1] ?? "")
    const start = records.findLastIndex((line) => line.startsWith("app starting {"))
    const entry = Number(records[start]?.match(/^ {2}marks: \{\s+entry: (\d+),/m)?.[1])
    if (!(created <= entry && entry <= now)) return
    for (const record of records.slice(start + 1)) {
      const urls =
        /^deep link received (?:at launch|via second-instance) \{\s+urls: \[([\s\S]*)\]\s+\}\s*$/.exec(record)?.[1] ??
        /^deep link received via open-url \{\s+url: ('[^']+')\s+\}\s*$/.exec(record)?.[1]
      if (!urls) continue
      for (const value of urls.split(",")) {
        const url = /^\s*'([^']+)'\s*$/.exec(value)?.[1]
        if (url && pattern.test(url)) return url
      }
    }
  } catch {
    return
  }
}
