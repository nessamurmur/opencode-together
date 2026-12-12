import { expect, test } from "bun:test"
import "@opentui/solid/preload"

const { testRender } = await import("@opentui/solid")
const { prepareStackTrace, stackTraceLimit } = Error
const { Diff } = await import("../src/tui/diff.tsx")
Object.assign(Error, { prepareStackTrace, stackTraceLimit })

async function render(first, second = []) {
  const client = {
    event: { subscribe: () => [] },
    message: {
      list: async () => ({
        data: [{ type: "user", id: "one" }, { type: "location-switched" }, { type: "user", id: "two" }],
        cursor: {},
      }),
    },
    session: { diff: async ({ from }) => (from === "one" ? first : second) },
  }
  const ctx = {
    client,
    themeMode: "dark",
    theme: { text: { base: "#ffffff" } },
  }
  const screen = await testRender(() => Diff({ ctx, sessionID: "session", focused: true }), { width: 44, height: 10 })
  await Bun.sleep(0)
  await screen.flush()
  return screen
}

const binary = { file: "cover.bin", patch: "", additions: 0, deletions: 0 }
const text = {
  file: "books.txt",
  patch: "--- a/books.txt\n+++ b/books.txt\n@@ -1 +1 @@\n-old\n+new\n",
  additions: 1,
  deletions: 1,
}

test("Page Down scrolls a long hunk and Page Up scrolls back", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `+book ${i + 1}`)
  await using screen = await render([{ ...text, additions: 40, patch: `@@ -1 +1,40 @@\n-old\n${lines.join("\n")}\n` }])
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("-old")
  expect(screen.captureCharFrame()).not.toContain("+book 40")
  for (let i = 0; i < 8; i++) {
    screen.mockInput.pressKey("\x1b[6~")
    await screen.flush()
  }
  expect(screen.captureCharFrame()).toContain("+book 40")
  expect(screen.captureCharFrame()).toContain("← Files  books.txt")
  expect(screen.captureCharFrame()).not.toContain("-old")
  screen.mockInput.pressKey("\x1b[5~")
  await screen.flush()
  expect(screen.captureCharFrame()).not.toContain("+book 40")
})

test("Enter on a binary file shows binary file and Left returns to its row", async () => {
  await using screen = await render([text, binary])
  screen.mockInput.pressArrow("down")
  await screen.flush()
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("binary file")
  screen.mockInput.pressArrow("left")
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("+1 -1  books.txt")
  screen.mockInput.pressEnter()
  await screen.flush()
  expect(screen.captureCharFrame()).toContain("binary file")
})

test("clicking one path shows both worktree patches in order without file headers", async () => {
  await using screen = await render([binary, text], [{ ...text, patch: "@@ -8 +8 @@\n---before\n+++after\n" }])
  const rows = screen.captureCharFrame().split("\n")
  const y = rows.findIndex((line) => line.includes("books.txt"))
  await screen.mockMouse.click(rows[y].indexOf("books.txt"), y)
  await screen.flush()
  const frame = screen.captureCharFrame()
  expect(frame).toMatch(/@@ -1 \+1 @@\s+-old\s+\+new\s+@@ -8 \+8 @@\s+---before\s+\+\+\+after/)
  expect(frame).not.toContain("+++ b/books.txt")
})
