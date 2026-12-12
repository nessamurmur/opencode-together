# OpenCode Together

A plugin for [OpenCode](https://opencode.ai) that makes one OpenCode server feel like a shared room. Pair with a teammate, or run an agent session with a few people at once.

**Status: early.** Slice 1 works: a host runs `opencode serve` with this plugin, runs `/invite` in the terminal UI, and a teammate joins with one pasted line. Both see each other in a roster and can chat, and `/summary` sends the agent an edited summary of that chat. The OpenCode Desktop app shows the roster and chat too. So far it has been tested with two separate OpenCode installs on one Linux machine, not across two machines.

## Install

You need OpenCode V2 (tested with 2.5.1). The plugin has no build step: the folder is the plugin.

### On the host

1. Put the plugin in your OpenCode config's `plugins` folder:

   ```sh
   git clone https://github.com/nessamurmur/opencode-together ~/.config/opencode/plugins/together
   ```

   If you set `XDG_CONFIG_HOME`, use `$XDG_CONFIG_HOME/opencode/plugins/together`. The terminal UI part loads only from this folder, not from a `plugins` entry in `opencode.jsonc`. Do not list it in both places, or OpenCode refuses it as a duplicate.

2. Start a server your teammate can reach, with a password:

   ```sh
   OPENCODE_PASSWORD='a long password' opencode serve --hostname 100.64.0.1 --port 4096
   ```

   Use an address your teammate can reach, such as your VPN (for example Tailscale) or local network address. `--hostname 0.0.0.0` listens on every network interface. Nobody else needs this password.

3. Open the terminal UI against your server, from the project you want to share:

   ```sh
   OPENCODE_PASSWORD='a long password' opencode --server http://100.64.0.1:4096
   ```

### On a teammate's machine

Your teammate needs OpenCode, `curl` and `jq`, and the same plugin folder in their own config, because the terminal UI part runs on their machine:

```sh
git clone https://github.com/nessamurmur/opencode-together ~/.config/opencode/plugins/together
```

Without it they can still connect, but they see no roster or chat.

## Invite and join

1. **Host:** open the session you want to share and run `/invite`. It shows one line to send to a teammate, and copies it to your clipboard if your terminal allows that. The line holds a one-time pairing link. It works once, within 5 minutes.
2. Send the line to one teammate, over a channel only they can read.
3. **Teammate:** paste the line into `bash` or `sh` and press Enter. It trades the link for a session token with `curl` and `jq`, then opens the terminal UI in the host's session with that token in `OPENCODE_PASSWORD`. Nobody types a password, and the token is not printed or saved. The directory you run it from does not need to exist on the host.

If the link was already used or has expired, the line stops with "Could not use this invite" and the host runs `/invite` again.

**Anyone who joins this way has the same access to the server as the host.** OpenCode has no lower role, so they can read and change files, run commands and prompt the agent. The 5-minute limit is on the link, not on the access it gives. Only invite people you trust.

On a plain `http://` address, the token an invite hands out crosses the network unencrypted. So `/invite` only makes a line for:

- any `https://` address
- this machine
- a private network: a local network (10.x, 172.16–31.x, 192.168.x), IPv4 link-local (169.254.x.x), Tailscale (100.64.0.0/10 or a `*.ts.net` name), or IPv6 unique-local (fc00::/7)

On any other plain `http://` address, it makes no line and says why. That covers public addresses, host names it can't tell are private, and IPv6 link-local addresses (fe80::/10), which need an interface name a URL can't carry. To make the line anyway, run `/invite --insecure`.

A plain `http://` line that leaves this machine still crosses the network unencrypted, so `/invite` warns you. Send it over a VPN or a network you trust.

### Names, roster and chat

Your name in the room comes from `OPENCODE_TOGETHER_NAME`. A teammate can run `export OPENCODE_TOGETHER_NAME=Sam` before pasting the line. In the terminal UI, `/room name <name>` changes it. Without a name you show as "Guest" plus a number. Names are not checked, so a name is whatever each person types.

The session sidebar and `/room` list the people in the room. To chat while the agent works, use these terminal commands.

- **Room chat** (Ctrl+Alt+R or `/chat`) toggles the pane. Drag the divider to resize it. Chat takes the whole screen if the two panes have fewer than 108 columns available or the session would have fewer than 50. Vertical tabs count against the available space.
- **Message the room** (Ctrl+Alt+M) puts the cursor in chat. If your terminal intercepts either shortcut, find both commands in the command palette (Ctrl+P).
- Enter sends, Shift+Enter starts a new line and Esc returns to the prompt. Each room keeps its own draft. You can also send with `/chat <message>` from the prompt.
- A line like **room 2 · 3 new** above the prompt counts unread messages. Scroll to the bottom of chat to clear it. Page Up and Page Down scroll while you type in chat.

Chat stays on the host's machine and never reaches the coding agent. Only `/summary` shows it to a separate model.

In the terminal, `/bots` opens a full-screen list. Press **n** to give a bot a name and one job. Use the arrow keys to select a bot and **d** to delete it. Everyone on the server shares the list, which survives restarts.

In Desktop's **Side tabs** layout, open a saved session to see **Bots** above the session list. Choose **New** to create a bot, click its name to see its job, or choose **Delete**. The same keys work while **Bots** has focus.

### Switch room tabs

In the terminal and Desktop, open **Room** and click **Chat**, **Summary**, **Plan**, or **Diff**. Alt+1 through Alt+4 select the same tabs in order. Your chat draft stays in **Chat**. Incoming messages count as unread while you read another tab.

In the terminal, select **Summary** and press Enter to ask the summary model for a draft. On Desktop, **Summary** points you to the terminal command. **Plan** and **Diff** do not show session data yet.

### Send a chat summary to the agent

In the terminal UI, `/summary` turns the room's chat into a short summary: decisions, open questions and the next step. It opens in the **Summary** tab. Edit it there. Shift+Enter starts a new line. Enter sends only that text to the agent, under a first line "Room summary from <your name>". Esc cancels the draft. An empty draft sends nothing.

The raw chat never reaches the coding agent. A separate model writes the summary in its own throwaway session with every tool denied, and that session is deleted as soon as the summary is back or the model fails. That model does read the chat, so pick one you trust with it.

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

A local model works. For example, with [Ollama](https://ollama.com) running on the host, add it as a provider in the host's `opencode.json`, and the chat never leaves the host:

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

`/invite` makes a line for the terminal UI only.

### Behind an https proxy

If your server sits behind an https reverse proxy, such as Caddy, nginx, Cloudflare Tunnel or `tailscale serve`, the server only knows its own plain `http://` address, so `/invite` either refuses it or hands out a plain `http://` address that skips your proxy. Set `OPENCODE_TOGETHER_PUBLIC_URL` to the proxy's address where you start the terminal UI, and `/invite` uses that address instead of the server's own.

The proxy must pass every path through to the server.

```sh
OPENCODE_PASSWORD='a long password' opencode serve --hostname 127.0.0.1 --port 4096
caddy reverse-proxy --from opencode.example.com --to 127.0.0.1:4096
OPENCODE_TOGETHER_PUBLIC_URL=https://opencode.example.com OPENCODE_PASSWORD='a long password' opencode --server http://127.0.0.1:4096
```

With `tailscale serve 4096` instead of Caddy, set it to your machine's tailnet name, such as `https://host.example.ts.net`.

The value is a scheme, a host and an optional port, such as `https://opencode.example.com:8443`, with no path, user name, password, query or `#fragment`. An `https://` address gets a line with no warning. A plain `http://` address goes through the same checks as the server's own addresses above. If the value is not a valid address, `/invite` says so and makes no line.

## What it will do

OpenCode is server-first: several clients can connect to one `opencode serve`. This plugin adds the people part.

- **See who is in the room.** Desktop shows a colour and an icon. In the terminal, labels like `[S] Sam` gain a word like `(turtle)` while names overlap. If the word also matches, later arrivals get a number in join order.
- **Chat with each other.** Chat is kept on the host's machine and is never sent to the coding agent.
- **Send only the context you want.** `/summary` turns the chat into a summary you edit, and only your edited text goes to the agent.
- **See who is typing** and what they are looking at.
- **Join without typing a password.** An `/invite` command turns OpenCode's own short-lived pairing link into something you can paste to a teammate.

## Planned slices

Each slice should be something two real people can use.

1. **Roster, chat and invite.** Two teammates on the terminal UI or Desktop app see each other, chat, and join with `/invite`.
2. **Typing and attention.** "Sam is typing…" and who is looking at which session.
3. **Guest links.** A browser page with no install and no password: roster, chat and a read-only live view. The host can revoke a link.
4. **Guest drivers.** Guests the host approves can send prompts, and the host approves risky actions.

## Shipped beyond slice 1

- **Docked room chat.** Chat beside the session on Desktop and in the terminal. On narrow screens, switch between chat and the session.
- **Chat summaries.** Summarize the room chat, edit the summary, then send it to the agent: `/summary` in the terminal UI. Not in the Desktop app yet.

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

## Licence

[MIT](LICENSE)

The plugin bundles Yjs 13.6.33 and lib0 0.2.121 under the [MIT licence](vendor/yjs/LICENSE) so a fresh clone works without a package install.
