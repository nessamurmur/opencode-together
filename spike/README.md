# Feasibility spike (throwaway)

Code here answers the questions in [SPIKE.md](../SPIKE.md). It is not the plugin.

- `plugin/` is a V2 plugin with an in-memory room (`together` RPC: `join`, `say`, `beat`, `snapshot`). Its TUI part joins the room, shows roster and chat as toasts, adds `/say <text>`, and with `TOGETHER_SPIKE_LOG` set logs what the prompt holds.
- `desktop/gui.cjs` is a Desktop GUI plugin that joins a room on another server. Fill in its placeholders in a temp copy; never commit a password.
- `slice1.js` puts two clients in one room, shows each roster, chats both ways and checks the session is unchanged.
- `throughput.js`, `stall.js`, `rooms.js`, `listen.js`, `listen-chat.js` and `pair-redeem.js` are the checks.

Run against a throwaway server:

```sh
bun install
export OPENCODE_PASSWORD=<throwaway>
mkdir -p "$XDG_CONFIG_HOME/opencode/plugins" && ln -s "$PWD/plugin" "$XDG_CONFIG_HOME/opencode/plugins/together"
(cd <project dir> && opencode serve --hostname 127.0.0.1 --port 4517) &
bun slice1.js <project dir>
```
