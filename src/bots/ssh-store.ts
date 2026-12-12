import { randomUUID } from "node:crypto"
import { text } from "node:stream/consumers"
import { connectSSH, type Host, quote, sshOptions } from "../vm/ssh.ts"
import { type Bot, type BotStore, parseBot } from "./store.ts"

const storage = `
import json, os, sys, tempfile, uuid
from pathlib import Path

os.chdir(sys.argv[1])
work = os.stat(".")
if work.st_uid != os.geteuid() or work.st_mode & 0o022:
    sys.exit(1)
directory = Path("bots")
directory.mkdir(mode=0o700, exist_ok=True)
os.fchdir(os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW))

info = os.stat(".")
if info.st_uid != os.geteuid() or info.st_mode & 0o077:
    sys.exit(1)

records = []
request = json.load(sys.stdin.buffer)
if request == "list":
    with os.scandir() as entries:
        for entry in entries:
            if not entry.name.endswith(".json") or not entry.is_file(follow_symlinks=False):
                continue
            try:
                with os.fdopen(os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW), encoding="utf8") as file:
                    records.append([entry.name, file.read()])
            except (FileNotFoundError, UnicodeDecodeError):
                continue
else:
    key = request["id"] if request["op"] == "delete" else request["bot"]["id"]
    if str(uuid.UUID(key, version=4)) != key:
        sys.exit(1)
    path = Path(key + ".json")
    if request["op"] == "delete":
        path.unlink(missing_ok=True)
    else:
        temp = tempfile.NamedTemporaryFile(dir=".", delete=False)
        try:
            with temp:
                temp.write(json.dumps(request["bot"]).encode())
            os.replace(temp.name, path)
        finally:
            Path(temp.name).unlink(missing_ok=True)

delimiter = chr(0) + sys.argv[2] + chr(0)
print(delimiter + json.dumps(records) + delimiter)
`

export function sshBotStore(host: Host): BotStore {
  const options = sshOptions(host)
  const { port } = options
  if (
    !options.workDir.startsWith("/") ||
    !options.keyPath.startsWith("/") ||
    ![options.host, options.user].every((value) => typeof value === "string" && value.trim()) ||
    (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
  )
    throw new Error("Invalid SSH bot host")
  const command = `python3 -IBu -c ${quote(storage)} ${quote(options.workDir)}`

  async function run(request: "list" | { op: "create"; bot: Bot } | { op: "delete"; id: string }) {
    const marker = randomUUID()
    const { child, result } = connectSSH(options, `${command} ${quote(marker)}`)
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000)
    try {
      child.stdin.end(JSON.stringify(request))
      const output = await text(child.stdout)
      const reason = await result
      if (child.killed) throw new Error("SSH bot store timed out")
      if (reason) throw new Error(reason === "Remote VM failed" ? "Remote bot storage failed" : reason)
      const [, response, end] = output.split(`\0${marker}\0`)
      if (end === undefined) throw new Error("Incomplete SSH bot response")
      const records: unknown = JSON.parse(response)
      if (!Array.isArray(records)) throw new Error("Invalid SSH bot response")
      return records
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async list() {
      const bots: Bot[] = []
      for (const [file, contents] of await run("list")) {
        const bot = parseBot(contents)
        if (bot && file === `${bot.id}.json`) bots.push(bot)
      }
      return bots
    },
    async create({ name, job }) {
      const bot = parseBot(JSON.stringify({ id: randomUUID(), name, job }))
      if (!bot) throw new Error("Enter a bot name and one job.")
      await run({ op: "create", bot })
      return bot
    },
    async delete(id) {
      await run({ op: "delete", id })
    },
  }
}
