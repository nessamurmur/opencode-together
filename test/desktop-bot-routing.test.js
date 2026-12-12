import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import * as solid from "solid-js/dist/solid.js"

async function mount() {
  const calls = []
  const server = (name) => ({
    client: {
      rpc: () => ({
        listBots(_, { location }) {
          calls.push([name, "list", location])
          return { bots: [] }
        },
        createBot(_, { location }) {
          calls.push([name, "create", location])
        },
      }),
    },
  })
  const location = { directory: "work" }
  const [current, setCurrent] = solid.createSignal({ server: server("remote"), location })
  let section
  const list = {
    before(node) {
      section = node
      node.remove = () => {
        section = undefined
      }
    },
  }
  const gui = {
    createKeyed(read, mount) {
      solid.createRenderEffect(solid.on(read, (key) => key && mount(key)))
    },
  }
  const { outputs } = await Bun.build({
    entrypoints: ["src/desktop/bots.js"],
    format: "cjs",
    packages: "external",
  })
  const mod = {}
  const window = new EventTarget()
  const document = {
    querySelector: () => list,
    createElement: () => ({
      append(...children) {
        this.children = children
      },
      replaceChildren() {},
    }),
  }
  runInNewContext(await outputs[0].text(), {
    module: mod,
    require: (id) => ({ "solid-js": solid, "@opencode/plugin/gui": gui })[id],
    window,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document,
  })
  const dispose = solid.createRoot((stop) => {
    mod.exports.registerBots({
      add() {},
      sessions: { current },
      servers: { get: () => server("local") },
      dialogs: { prompt: () => "Finch" },
    })
    return stop
  })
  return { window, document, dispose, calls, setCurrent, location, section: () => section }
}

test("opening a remote draft never reads or writes local bots", async () => {
  const { dispose, calls, setCurrent, location, section } = await mount()
  try {
    const create = () => section()?.children[0].children[1].onclick()
    await Bun.sleep(0)
    await create()
    expect(calls).toEqual([
      ["remote", "list", location],
      ["remote", "create", location],
      ["remote", "list", location],
    ])
    setCurrent(undefined)
    await Bun.sleep(0)
    await create()
    expect(calls.filter(([name]) => name === "local")).toEqual([])
    expect(section()).toBeUndefined()
  } finally {
    dispose()
  }
})

test("Bot tab shortcuts take priority over Room even when Option changes the key", async () => {
  const { window, document, dispose } = await mount()
  const selected = []
  let open = true
  document.querySelector = (selector) =>
    open && selector.includes("Alt+2") ? { click: () => selected.push("Routines") } : null
  window.addEventListener("keydown", () => selected.push("Summary"), true)
  const press = () =>
    window.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key: "™",
        code: "Digit2",
        altKey: true,
      }),
    )
  try {
    press()
    open = false
    press()
    expect(selected).toEqual(["Routines", "Summary"])
  } finally {
    dispose()
  }
})
