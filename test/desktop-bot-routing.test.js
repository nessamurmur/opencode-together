import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import * as solid from "solid-js/dist/solid.js"

test("opening a remote draft never reads or writes local bots", async () => {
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
  runInNewContext(await outputs[0].text(), {
    module: mod,
    require: (id) => ({ "solid-js": solid, "@opencode/plugin/gui": gui })[id],
    window: new EventTarget(),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    document: {
      querySelector: () => list,
      createElement: () => ({
        append(...children) {
          this.children = children
        },
        replaceChildren() {},
      }),
    },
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
  try {
    const create = () => section?.children[0].children[1].onclick()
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
    expect(section).toBeUndefined()
  } finally {
    dispose()
  }
})
