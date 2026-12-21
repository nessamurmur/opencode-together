import type { Plugin } from "@opencode/plugin/tui"
import { classify } from "./address.ts"
import { copyFeedback, formatInviteMessage, type Invite, invite } from "./invite.ts"
import { showInviteDialog } from "./invite-dialog.tsx"
import { rpcMessage } from "./seat.ts"

export type HostedInviteResult = Invite | { readonly kind: "none" } | { readonly kind: "declined" }

export type InviteContext = {
  client: { server: Pick<Plugin.Context["client"]["server"], "info" | "pair"> }
  renderer: Pick<Plugin.Context["renderer"], "copyToClipboardOSC52">
  keymap?: Plugin.Context["keymap"]
  theme?: Plugin.Context["theme"]
  themeMode?: Plugin.Context["themeMode"]
  ui: {
    dialog: Pick<Plugin.Context["ui"]["dialog"], "alert" | "confirm"> &
      Partial<Pick<Plugin.Context["ui"]["dialog"], "show" | "clear">> & {
        set?: Plugin.Context["ui"]["dialog"]["set"]
      }
    router: Pick<Plugin.Context["ui"]["router"], "current">
    toast: Plugin.Context["ui"]["toast"]
  }
}

export function serverArg(argv: readonly string[] = process.argv): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--server") return argv[i + 1]
    if (arg.startsWith("--server=")) return arg.slice("--server=".length)
  }
  return undefined
}

function inviteTarget(
  infoUrls: readonly string[],
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const connected = serverArg(argv)
  const configured = env.OPENCODE_TOGETHER_PUBLIC_URL?.trim()
  const publicUrl = configured || (connected && classify(connected) === "https" ? connected : undefined)
  const urls = connected && classify(connected) !== "loopback" ? [...infoUrls, connected] : infoUrls
  return { urls, publicUrl }
}

async function showInviteResult(ctx: InviteContext, made: Invite) {
  const message =
    made.kind === "line"
      ? formatInviteMessage(made, copyFeedback(ctx.renderer.copyToClipboardOSC52(made.line)))
      : made.message
  const { dialog } = ctx.ui
  if (made.kind === "line" && ctx.keymap && dialog.show && dialog.clear) {
    await showInviteDialog(
      {
        keymap: ctx.keymap,
        theme: ctx.theme as Plugin.Context["theme"],
        themeMode: ctx.themeMode as Plugin.Context["themeMode"],
        ui: { dialog: { ...dialog, show: dialog.show, clear: dialog.clear } },
      },
      "Invite a teammate",
      message,
    )
    return
  }
  const closed = dialog.alert({ title: "Invite a teammate", message })
  dialog.set?.({ size: "xlarge" })
  await closed
}

export async function runInvite(
  ctx: InviteContext,
  options: {
    readonly insecure?: boolean
    readonly hostedInvite?: (insecure: boolean) => Promise<HostedInviteResult>
    readonly argv?: readonly string[]
    readonly env?: Readonly<Record<string, string | undefined>>
  } = {},
) {
  const insecure = Boolean(options.insecure)
  try {
    const hosted = options.hostedInvite ? await options.hostedInvite(insecure) : ({ kind: "none" } as const)
    if (hosted.kind === "declined") return
    if (hosted.kind !== "none") return await showInviteResult(ctx, hosted)

    const route = ctx.ui.router.current()
    const [info, pairing] = await Promise.all([ctx.client.server.info(), ctx.client.server.pair()])
    const { urls, publicUrl } = inviteTarget(info.urls, options.argv, options.env)
    const input = {
      urls,
      publicUrl,
      code: pairing.code,
      expiresInSeconds: pairing.expires_in,
      sessionID: route.type === "session" ? route.sessionID : undefined,
      insecure,
    }
    let made = invite(input)
    if (made.kind === "lan") {
      const confirmed = await ctx.ui.dialog.confirm({
        title: "Trust this network?",
        message: made.message,
      })
      if (!confirmed) return
      made = invite({ ...input, insecure: true })
    }
    await showInviteResult(ctx, made)
  } catch (error) {
    ctx.ui.toast.show({ message: rpcMessage(error), variant: "error" })
  }
}
