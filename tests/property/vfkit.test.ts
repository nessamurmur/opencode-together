import { expect, test } from "bun:test"
import * as hegel from "@hegeldev/hegel"
import * as gs from "@hegeldev/hegel/generators"
import { botSpec } from "../../src/vm/index.ts"
import { vfkitArgs } from "../../src/vm/vfkit.ts"

const name = gs.sampledFrom(["a", "two words", "é", "disk=1", "$(false)", "--device", "?#%"])
const spec = { ...botSpec(), image: "/boot/kernel", disk: "/boot/initrd" }

test("vfkit exposes only the requested disks, all read-only, with no network device", () => {
  hegel.test((tc) => {
    const disks = tc.draw(gs.arrays(name, { maxSize: 8 }), "disks")
    const mounts = disks.map((disk) => `/mnt/${disk}`)
    const dir = `/run/${tc.draw(name, "directory")}`
    const args = vfkitArgs({ ...spec, mounts }, dir)
    const devices: string[] = []
    for (let i = 0; i < args.length; i += 2) {
      const value = args[i + 1]
      switch (args[i]) {
        case "--device":
          devices.push(value)
          break
        case "--bootloader":
          expect(value).toMatch(/^linux,kernel=\/boot\/kernel,initrd=\/boot\/initrd,cmdline="[^/,]+"$/)
          break
        case "--restful-uri":
          expect(decodeURIComponent(value)).toBe(`unix://${dir}/api`)
          break
        case "--cpus":
        case "--memory":
          expect(value).toMatch(/^\d+$/)
          break
        default:
          throw new Error(`Unexpected vfkit flag: ${args[i]}`)
      }
    }
    expect(devices).toEqual([
      `virtio-vsock,port=52,socketURL=${dir}/v`,
      ...mounts.map((mount) => `virtio-blk,path=${mount},readonly`),
    ])
  })
})

test("vfkit rejects paths that traverse directories or inject another device option", () => {
  hegel.test((tc) => {
    const file = tc.draw(name, "name")
    const bad = tc.draw(gs.sampledFrom([file, `/mnt/../${file}`, `/mnt/${file},path=/other`, `/mnt/${file}\0`]), "path")
    const field = tc.draw(gs.sampledFrom(["image", "disk", "mounts", "dir"]), "field")
    const input = field === "mounts" ? { ...spec, mounts: [bad] } : { ...spec, [field]: bad }
    expect(() => vfkitArgs(input, field === "dir" ? bad : "/run")).toThrow("Invalid vfkit path")
  })
})
