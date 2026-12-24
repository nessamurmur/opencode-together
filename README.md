# OpenCode Together

A plugin for [OpenCode](https://opencode.ai) that makes one OpenCode server feel like a shared room. Pair with a teammate, or run an agent session with a few people at once.

**Very early preview. This plugin is not ready for production.** So far we've tested two separate OpenCode installs on one Linux machine. Please try it in a disposable environment with a trusted teammate and [leave feedback](https://github.com/nessamurmur/opencode-together/issues/new). Keep invite links, credentials and private code out of public issues.

## Install

You need OpenCode V2 (tested with 2.5.1). The plugin has no build step: the folder is the plugin.

1. Put the plugin in your OpenCode config's `plugins` folder:

   ```sh
   git clone https://github.com/nessamurmur/opencode-together ~/.config/opencode/plugins/together
   ```

   If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode/plugins/together`. The terminal UI part loads only from this folder, not from a `plugins` entry in `opencode.jsonc`. Do not list it in both places, or OpenCode refuses it as a duplicate.

2. Open your project in OpenCode.

### On the host

To start a new temporary session, run `/host` from your local project in the terminal or choose **Host a room** in Desktop's command palette. Choose **This machine only** for a local test, pick your tailnet or confirm a trusted LAN. Send the link privately to one [terminal](#join-from-the-terminal) or [Desktop](#join-from-desktop) guest you trust with full server access.

To invite someone outside your network, install the Tailscale CLI, sign in to your own account, and [enable Funnel](https://tailscale.com/kb/1223/funnel#enable-funnel). The free plan works. Funnel is off by default. It makes the room server public on the internet. Choose **Share beyond my network** and confirm. The link contains the public HTTPS address, session ID, and a single-use code that expires in five minutes. It contains no guest credential. If the code expires or someone uses it first, open the host menu in the terminal or Desktop and choose **New guest invite**. In the terminal, **New guest invite** works for Funnel as well as the room's own tailnet, LAN or local address. Desktop offers it while Funnel is on.

In the terminal, close the invite dialog to enter the temporary session. Run `/exit` to return to your local session and keep the hosted room open. The Room area shows **You're not in this room yet** until you return or stop sharing. While the room is open, `/invite` creates a guest invite on that room's network from either session. Run `/host` again for **New guest invite**, **Re-enter room**, **Join in another terminal** or **Stop sharing**. Keep the command for your second terminal private. While Funnel is active, **Turn off Funnel** keeps the room on this machine.

In Desktop, your current session stays open. Choose **Host a room** again, then **Copy my pairing link**. Paste it into **Pairing link** in Desktop's **Add server** dialog. The host menu also lets you get a new Funnel invite, turn off Funnel or stop sharing.

**Stop sharing** closes any active Funnel, disconnects everyone and discards the temporary session. Changes to project files remain.

### On a teammate's machine

Install OpenCode CLI or Desktop and the same plugin in your own config. Only the shell command needs `curl` and `jq`.

```sh
git clone https://github.com/nessamurmur/opencode-together ~/.config/opencode/plugins/together
```

Without it they can still connect, but they see no roster or chat.

## Invite and join

**Invite only someone you trust.** Guests get full server access. They can read and change files, run commands, and prompt the agent. The link works once within five minutes. Access continues after the link expires.

Open the session you want to share. Run `/invite` in the terminal or select **Room** then **Invite** in Desktop. Send one invite privately.

- Send the copied link to a terminal or Desktop guest. If your terminal blocks clipboard access, copy the **Desktop link** from the dialog.
- If a guest prefers a shell command, choose **Copy terminal command** in Desktop or copy the **Terminal** command as one line from the terminal dialog.

The command contains the same link. Once a guest joins, neither works again. If the code expires or someone uses it first, ask for a new invite.

### Join from the terminal

In OpenCode, run `/join <link>` with the full invite link. Line breaks or spaces inside a pasted link, for example from a link that wrapped on screen, are ignored. OpenCode saves the command in your local prompt history. Check the server address before you confirm. Each room keeps separate prompt history and stashed drafts on your machine. Run `/exit` to return to your original terminal UI.

If the host sent a shell command, review it first. Paste it into `bash` or `sh` and press Enter. It pairs with the server and opens the host's session in OpenCode. Only OpenCode receives the guest credential in `OPENCODE_PASSWORD`.

### Join from Desktop

Copy everything after the first `#` in the link. In **Settings**, open **Server** or **Servers** and choose **Add server**. Paste into **Pairing link**, select **Add server**, and open the host's session. The site does not open Desktop yet.

### Choose a network

Invites prefer Tailscale. To choose a specific network, bind the server to its address when you start it. A loopback link works only on the host machine.

Plain HTTP exposes the pairing code and guest credential to anyone who can read the traffic. If you see a warning, check that you are on your tailnet or a trusted LAN. Then confirm **Copy link** in Desktop or **Confirm** in the terminal (or run `/invite --insecure` to skip the prompt). Public and unknown addresses require HTTPS.

### Names, roster and chat

Your name in the room comes from `OPENCODE_TOGETHER_NAME`. A teammate can run `export OPENCODE_TOGETHER_NAME=Sam` before starting the terminal UI. In the terminal UI, `/room name <name>` changes it. Without a name you show as "Guest" plus a number. Names are not checked, so a name is whatever each person types.

The session sidebar and `/room` list the people in the room. To chat while the agent works, use these terminal commands.

- **Room chat** (Ctrl+Alt+R or `/chat`) toggles the pane. Drag the divider to resize it. Chat takes the whole screen if the two panes have fewer than 108 columns available or the session would have fewer than 50. Vertical tabs count against the available space.
- **Message the room** (Ctrl+Alt+M) puts the cursor in chat. If your terminal intercepts either shortcut, find both commands in the command palette (Ctrl+P).
- Enter sends, Shift+Enter starts a new line and Esc returns to the prompt. Each room keeps its own draft. You can also send with `/chat <message>` from the prompt.
- A line like **room 2 · 3 new** above the prompt counts unread messages. Scroll to the bottom of chat to clear it. Page Up and Page Down scroll while you type in chat.

The host stores room chat. The room shows up to 500 messages from the last seven days. When the draft is empty, choosing **Summarize chat**, pressing Enter in the summary editor or running `/summary` asks a [model](#send-a-chat-summary-to-the-agent) to read the chat in a separate session. It can be the same model you use for coding. Sending the shared draft gives the coding agent the text and the sender's name.

In the terminal, `/bots` opens a full-screen list. Press **n** to give a bot a name and one job. Use the arrow keys to select a bot and **d** to delete it. Everyone on the server shares the list, which survives restarts. Press **Enter** to open a bot. In **Chat**, type a message and press **Enter**. Everyone on the server can watch the reply stream in and read the conversation after a restart. The bot uses the provider and project instructions of the first project that opens it. **Tab** cycles through **Chat**, **Routines**, **Computer**, and **Reports**. **Alt+1** to **Alt+4** pick a tab. **Esc** goes back to the list.

By default, the server stores bot definitions locally. To store them over SSH, set `OPENCODE_TOGETHER_BOT_HOST` before starting the server. Use a JSON object with `host`, `user`, `keyPath` (private key), `knownHostsPath` (pinned host key file), `workDir` and an optional numeric `port`. Use absolute paths. The SSH host needs Python 3.8 or later and a `workDir` that only the SSH account can write to. The `bots` subdirectory must be private to that account. The server reads and writes definitions in `workDir/bots`. Switching stores leaves existing bots in place.

Temporary rooms ignore `OPENCODE_TOGETHER_BOT_HOST`. Each room starts with an empty local bot list and discards it when you stop sharing.

In Desktop's **Side tabs** layout, open a saved session to see that server’s **Bots** above the session list. Drafts hide **Bots** until you open a saved session. Choose **New** to create a bot or **Delete** to remove one. Select a bot to open **Chat**. Press **Enter** to send a message. Desktop and the terminal show the same live reply and saved history. The same keys work while **Bots** has focus.

Run `bun scripts/bot-memory.ts` to try bot memory on a temporary server with a scripted model. The test plugin loads up to 4,096 UTF-8 bytes from each bot's `memory/MEMORY.md` at session start and searches `memory/notes/` on request.

Run `bun scripts/bot-routines.ts` with OpenCode 2.5.1 to try scheduled prompts on a temporary server with a scripted model. The test plugin lets a bot create, list, pause, and delete its own routines. It accepts intervals of at least 15 minutes and reserves up to 96 runs per bot per UTC day.

In **Chat**, ask a bot to save a fact, search its notes, or create, list, pause, and delete routines. The terminal and Desktop show each tool call. Bots cannot use native OpenCode tools.

Open a bot from a saved session and ask it to post a report. Only the room you sent the request from gets the card. It shows the bot's short ID and name, the title, and the first line. To post a report, use a bot whose name is at most 24 characters long. Keep the title to one line of up to 160 characters and the first line of the body to 1,800 characters.

Open **Reports** with **Alt+4** to read the full reports, newest first. Everyone on the server can read the bot's reports across rooms.

Ask a bot in **Chat** to save or revise a skill. Only that bot receives the instructions on its next run. Press **Alt+S** in the bot view or choose **Skills** beside the bot in Desktop to read them. Both readers tell you if the server lacks skill support.

Each `skills/<name>/SKILL.md` holds up to 8,192 UTF-8 bytes. Start with a flat YAML block between `---` lines, then write the instructions. Put each field on its own unindented line and use each key once. The `name` must match the folder and the `description` must be nonempty text. An invalid revision leaves the saved skill intact.

### Switch room tabs

In the terminal and Desktop, open **Room** and click **Chat**, **Summary**, **Plan**, or **Diff**. Alt+1 through Alt+4 select the same tabs in order. Your chat draft stays in **Chat**. Incoming messages count as unread while you read another tab.

Open **Summary** in Desktop or the terminal to edit one draft together, see who is editing, and send it to the agent.

Open **Plan** to follow the agent's tasks and their status. The list updates each time the agent uses `todowrite` in this session. OpenCode 2.5.1 leaves that tool off by default, so you may see an empty list.

Open **Diff** to see lines added and removed per file as the agent works. Diff compares the first and last turns in each uninterrupted stay in a worktree, including edits made between turns. It sums those net additions and deletions across worktrees into one row per path. If you switch worktrees during a turn, OpenCode may still reject the comparison. Click a file or select it with Up and Down and press Enter. Page Up and Page Down scroll the hunks. Press Left to return to the file list.

### Send a chat summary to the agent

If the host [enabled the summary edit log](docs/summary.md#opt-in-to-the-summary-edit-log) for this room, Send is disabled in both the terminal and Desktop. If an earlier Send has no receipt, both clients show it read-only. In the terminal, press Ctrl+R to retry an unconfirmed edit or refresh the draft.

In the terminal, open **Summary** to write together. `/summary` opens the shared draft or asks a model to summarize the chat if the draft is empty. Everyone in the room can see edits as you type. Shift+Enter starts a new line. Esc leaves the draft in the room. With text in the draft, Enter sends it to the agent under `Room summary from <your name>` and locks the draft for everyone. If someone sends while you type, look for your edit in a new draft or the [recovery message](docs/summary.md#editing-together).

If you write a client, see the [shared summary API](docs/summary.md) for range edits and retries.

Together keeps room chat out of the coding prompt. If you request a summary, the model reads the chat in a temporary session with all tools denied. Pick a provider you trust with the conversation. Together tries to remove the temporary session when the request finishes. An interruption or failed cleanup can leave it on the server.

The model that writes the summary is:

1. the plugin's `summaryModel` option, as `provider/model` (any other value stops `/summary` with an error, so the chat goes nowhere you did not pick);
2. otherwise OpenCode's small model (`small_model`, which OpenCode 2.5.1 keeps as the `title` agent's model);
3. otherwise the session's model.

`summaryModel` is read on the machine that runs `/summary`. Set it in that machine's terminal UI config, `~/.config/opencode/cli.json` (or `$XDG_CONFIG_HOME/opencode/cli.json`), with the full path of the plugin folder:

```json
{
  "plugins": [
    { "package": "/home/you/.config/opencode/plugins/together", "options": { "summaryModel": "ollama/llama3.2" } }
  ]
}
```

To generate summaries locally with [Ollama](https://ollama.com) running on the host, select a local model as above and add the provider to the host's `opencode.json`.

```json
{
  "providers": {
    "ollama": {
      "package": "@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:11434/v1" },
      "models": { "llama3.2": {} }
    }
  }
}
```

### Desktop

Install the same plugin folder on the Desktop machine. Open a session and choose **Room** in the side panel. You can keep chatting while the agent works. Switch to another tab to see a count like **Room · 3**. It clears when you reach the bottom of the chat. If you close the side panel, its tabs disappear too.

- **Room chat** (Mod+Alt+Shift+R) toggles the panel. **Message the room** (Mod+Alt+M) puts the cursor in chat. Mod is Command on macOS and Ctrl elsewhere. Both commands are in the palette.
- Enter sends. Shift+Enter adds a line. Esc returns to the session prompt. Each session keeps its own unsent draft on this device.
- Drag the divider to resize chat between 320 and 420 pixels. If there isn't room for chat and 480 pixels of session, chat opens on its own screen. Below 768 pixels use the mobile **Room** tab. Choose **Back to session** to return.

### Behind an https proxy

If your server sits behind an https reverse proxy, such as Caddy, nginx, Cloudflare Tunnel or `tailscale serve`, the server only knows its own plain `http://` address, so `/invite` either refuses it or hands out a plain `http://` address that skips your proxy. Set `OPENCODE_TOGETHER_PUBLIC_URL` to the proxy's address where you start the terminal UI, and `/invite` uses that address instead of the server's own.

Desktop uses the HTTPS address you connected to. The proxy must pass every path through to the server.

```sh
OPENCODE_PASSWORD='a long password' opencode serve --hostname 127.0.0.1 --port 4096
caddy reverse-proxy --from opencode.example.com --to 127.0.0.1:4096
OPENCODE_TOGETHER_PUBLIC_URL=https://opencode.example.com OPENCODE_PASSWORD='a long password' opencode --server http://127.0.0.1:4096
```

With `tailscale serve 4096` instead of Caddy, set it to your machine's tailnet name, such as `https://host.example.ts.net`.

The value is a scheme, a host and an optional port, such as `https://opencode.example.com:8443`, with no path, user name, password, query or `#fragment`. The same network checks apply. An invalid address stops the invite.

## Allow HTTPS from a Firecracker guest

Guests start without network access. [Build the guest image](CONTRIBUTING.md#test-the-micro-vm), then set `egress` in the bot's VM spec. The local backend reuses a running VM by bot ID. Destroy the VM before you change its rules.

In this example, `bot` is a saved bot and `host` is the exact DNS name to allow.

```ts
import type { EgressSpec } from "./src/vm/egress.ts"
import { botSpec, localBackend } from "./src/vm/index.ts"

const backend = localBackend()
const spec: EgressSpec = { ...botSpec(bot.id), egress: [{ host }] }
const opts = { timeoutMs: 30_000 }
const vm = await backend.create(spec, opts)
try {
  for await (const event of backend.exec(vm, ["wget", "-O", "-", `https://${host}/`], opts)) {
    if ("stdout" in event) process.stdout.write(event.stdout)
    if ("stderr" in event) process.stderr.write(event.stderr)
    if ("code" in event && event.code) throw new Error("Download failed")
  }
} finally {
  await backend.destroy(vm, opts)
}
```

BusyBox `wget` sends requests over vsock to the host proxy. The proxy makes HTTPS GET requests on port 443. It refuses IP literals, nonpublic DNS answers, redirects, compressed responses, and bodies over 4 MiB. Each VM can fetch up to four pages at once.

For a trusted service, use `{ host, auth: "bearer" }`. Store the token on the host with `Bun.secrets.set` under service `opencode-together` and name `<bot ID>:<lowercase host without a final dot>`. The proxy adds the Authorization header after it checks the destination. The guest can use the credential on every path at that host.

## What it will do

OpenCode is server-first: several clients can connect to one `opencode serve`. This plugin adds the people part.

- **See who is in the room.** Desktop shows a colour and an icon. In the terminal, labels like `[S] Sam` gain a word like `(turtle)` while names overlap. If the word also matches, later arrivals get a number in join order.
- **Chat with each other.** The host stores room chat separately from the coding prompt.
- **Edit a shared draft.** Open **Summary** to write together. Sending adds your name and the draft to the coding session.
- **Planned** — see who is typing and what they are looking at.
- **Join without typing a password.** An `/invite` command turns OpenCode's own short-lived pairing link into something you can paste to a teammate.

## Planned slices

Each slice should be something two real people can use.

1. **Roster, chat and invite.** Two teammates on the terminal UI or Desktop app see each other, chat, and join with `/invite`.
2. **Typing and attention.** "Sam is typing…" and who is looking at which session.
3. **Guest links.** A browser page with no install and no password: roster, chat and a read-only live view. The host can revoke a link.
4. **Guest drivers.** Guests the host approves can send prompts, and the host approves risky actions.

## Shipped beyond slice 1

- **Docked room chat.** Chat beside the session on Desktop and in the terminal. On narrow screens, switch between chat and the session.
- **Chat summaries.** In the terminal, `/summary` opens the shared draft and requests a summary if it’s empty. Desktop shares the same draft. Review the text before you send it.

## What it cannot do (today)

- OpenCode does not tell a plugin who is calling, so names are whatever each client says they are. Anyone you invite with OpenCode's own link has full access.
- The OpenCode browser app does not load third-party plugin UI.
- Showing a teammate's actual text cursor is not possible with the current plugin API.

## Scope

- OpenCode V2 only.
- No hosted relay. Connect over your local network, a VPN such as Tailscale, or a tunnel you run yourself.
- MIT licensed.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

With OpenCode 2.5.1 installed, run `bun test test/hands-opencode.test.ts` to try the four VM tools on a project copy. The test grants VM access explicitly and uses a fake backend if Firecracker is unavailable. Regular bot chat has memory, routine and skill tools. A room prompt also enables reports. VM tools require a separate grant.

The copy keeps file execute bits and makes directories private. It skips files and directories whose names contain a colon or backslash. The first successful tool result tells the bot if that happened. `vm_patch` rejects files that aren't valid UTF-8 and leaves them unchanged.

## Licence

[MIT](LICENSE)

The plugin bundles Yjs 13.6.33 and lib0 0.2.121 under the [MIT licence](vendor/yjs/LICENSE) so a fresh clone works without a package install.
