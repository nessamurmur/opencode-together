# Feasibility spike: OpenCode Together

One-day spike against OpenCode **2.5.1** (compiled `opencode` binary, Bun 1.4.4 inside), plus OpenCode Desktop 2.5.1 (Linux x86_64 AppImage) and OpenCode v2.5.1 run from source under plain Bun 1.4.4. Every result below comes from a real run on one Linux machine, against a throwaway server bound to `127.0.0.1` with a throwaway password and data directory. Secrets are shown as `<redacted>`. `<tmp>` is a temp directory. The code is in [`spike/`](spike/) and is throwaway.

## Results

| # | Check | Result | One-line evidence |
| --- | --- | --- | --- |
| 1 | TUI accepts a pairing link | **FAIL** (workaround **PASS**) | `opencode --server <pairing link>` exits with "requires a password; set OPENCODE_PASSWORD". Redeeming the link with `curl` and passing the token as `OPENCODE_PASSWORD` opens the TUI. One line, no typed password. |
| 2 | TUI plugin reads prompt text and caret | **PASS** | A TUI plugin logged `{"text":"hello world","cursorOffset":8}` from `ctx.renderer.currentFocusedEditor`, unpatched. The field is undocumented. |
| 3 | RPC event throughput on `/api/event` | **PASS** | 3 clients × 4/s × 60 s: 723 sent, 723/723 received on each of 3 streams, 0 drops, p99 13 ms. A stream whose reader stalls is closed by the server after its 4,096-event queue fills; other streams are unaffected. |
| 4 | Two directories hit the same room state | **FAIL** | Clients in `<tmp>/projA` and `<tmp>/projB` reach two plugin instances with separate memory (rosters `[ada]` and `[bo]`). `ctx.storage` and `globalThis` are shared, so a room can live there. |
| 5 | Desktop plugin reaches another server's RPC | **PASS** (loopback, not across a network) | A Desktop GUI plugin joined the room on the test server via `ctx.servers.get(id).client.rpc(...)`, said hello (seen by a headless client), and received chat events back. |
| 6 | Server part opens its own listener | **PASS** | `node:http` and `Bun.serve` (HTTP and WebSocket) answered from inside the compiled binary and from OpenCode run under plain Bun. |

**Slice 1 proof: PASS.** Two TUIs (Cam, and Bo who joined through the pairing-link one-liner) and a headless client (Ada) saw each other in a roster with colour and icon and chatted through the plugin RPC. The session list, message list, inbox and model context were unchanged after chatting.

## Setup used for every check

```sh
export HOME=<tmp>/home XDG_CONFIG_HOME=<tmp>/home/.config   # and XDG_DATA/STATE/CACHE_HOME under <tmp>/home
export OPENCODE_PASSWORD=<redacted>                         # throwaway
ln -s "$PWD/spike/plugin" "$XDG_CONFIG_HOME/opencode/plugins/together"
cd <tmp>/projA && opencode serve --hostname 127.0.0.1 --port 4517
```

```
server listening on http://127.0.0.1:4517
```

The spike plugin registers RPC `together` with methods `join`, `say`, `beat`, `snapshot` and events `presence`, `chat`, `beat` ([`spike/plugin/rpc.js`](spike/plugin/rpc.js)). `join` returns a `memberID` and a random `secret`; `say` and `beat` need both.

Installing it by path in `opencode.jsonc` (`"plugins": ["<path>"]`) loaded only the server and RPC parts (`features: {server, rpc}`). The TUI part loaded only from the config `plugins/<name>/` folder. Having both installed gives `Duplicate plugin ID: together`, so the folder alone is used.

## 1. TUI and pairing links

**Result: FAIL for the link itself. The least-typing path is one shell line.**

The raw link as `--server` (no password in the environment):

```sh
opencode --server 'http://127.0.0.1:4517/auth/connect/<redacted>' <tmp>/projA
```
```
Error: Server at http://127.0.0.1:4517/auth/connect/<redacted> requires a password; set OPENCODE_PASSWORD
EXIT=1
```

`--server 'http://127.0.0.1:4517?auth_token=<pairing code>'` fails the same way. Read in code: the CLI sends only Basic auth from `OPENCODE_PASSWORD` for `--server` (`packages/cli/src/services/server-connection.ts`). The server accepts a pairing **session token** in the Basic password slot (`packages/server/src/middleware/authorization.ts`, `pairedRequest`).

Redeeming a link as a joiner would ([`spike/pair-redeem.js`](spike/pair-redeem.js)):

```
pair: code=<redacted> expires_in=300s; redeemed without password -> token=<redacted> (54 chars)
redeem same code again: rejected ( Pairing link expired or already used)
API with token as Basic password: server.info ok, version=2.5.1
API with no credential: rejected ( Authentication required)
```

`curl` of the link returns the token as JSON when asked for JSON, and a cookie redirect for browsers:

```
$ curl -s -i -H 'accept: application/json' http://127.0.0.1:4517/auth/connect/<redacted>
HTTP/1.1 200 OK
content-type: application/json
{"token":"<redacted>"}
```

The one-line join that worked, in a real TUI under `tmux`, with no password in the environment:

```sh
LINK='http://127.0.0.1:4517/auth/connect/<redacted>'
OPENCODE_PASSWORD=$(curl -s -H 'accept: application/json' "$LINK" | jq -r .token) opencode --server "${LINK%%/auth/*}" <tmp>/projB
```
```
  ┃  Ask anything… "What is the tech stack of this project?"
  ┃  Build · Muse Ember 1.1 Free OpenCode Go
  <tmp>/projB                            shift+tab agents  ctrl+p commands
```

The joiner needs `curl` and `jq`. The token is the 400-day owner-equivalent session the plan describes; this line keeps it in the TUI process's environment and nowhere else.

## 2. TUI typing and caret

**Result: PASS, through an undocumented field.**

[`spike/plugin/tui.js`](spike/plugin/tui.js) polls `ctx.renderer.currentFocusedEditor` every 250 ms and logs `plainText` and `cursorOffset` when they change. In a TUI under `tmux` I typed `hello world` (no Enter), pressed Left three times, then Home:

```sh
tmux send-keys -t typing -l "hello world"; tmux send-keys -t typing Left Left Left; tmux send-keys -t typing Home
```
```
{"type":"Qp","text":"","cursorOffset":0,"logicalCursor":{"row":0,"col":0,"offset":0}}
{"type":"Qp","text":"hello world","cursorOffset":11,"logicalCursor":{"row":0,"col":11,"offset":11}}
{"type":"Qp","text":"hello world","cursorOffset":8,"logicalCursor":{"row":0,"col":8,"offset":8}}
{"type":"Qp","text":"hello world","cursorOffset":0,"logicalCursor":{"row":0,"col":0,"offset":0}}
```

No patching. Caveats: `renderer` is typed as OpenTUI's `CliRenderer`, but `currentFocusedEditor` is not part of OpenCode's documented plugin API. The class name is minified (`Qp`), so `instanceof` checks are out; read the fields directly. Upstream tests use the same field (`packages/tui/test/prompt-cursor.test.tsx`).

## 3. RPC event throughput

**Result: PASS at the planned rate, with a lot of headroom. A stalled reader loses its stream, as documented.**

[`spike/throughput.js`](spike/throughput.js): N clients join the room in one directory. Each sends `beat` RPCs at a fixed rate; the plugin emits one `beat` event per call. Every client has its own `/api/event` stream and counts the beats it receives from everyone. Latency is receive time minus send time, same machine, so it includes the RPC call and the fan-out.

```sh
bun spike/throughput.js <tmp>/projA 3 4 60
```
```
clients=3 rate=4/s each duration=60s stallMs=0 totalSent=723
client0: sent=241 received=723/723 dropped=0 p50=5ms p99=13ms max=20ms streamEnded=false errors=[]
client1: sent=241 received=723/723 dropped=0 p50=5ms p99=13ms max=20ms streamEnded=false errors=[]
client2: sent=241 received=723/723 dropped=0 p50=5ms p99=13ms max=20ms streamEnded=false errors=[]
```

Higher rates, same script:

| Clients × rate × time | Sent | Received per stream | Drops | p50 / p99 / max |
| --- | --- | --- | --- | --- |
| 3 × 4/s × 60 s | 723 | 723 | 0 | 5 / 13 / 20 ms |
| 3 × 200/s × 15 s | 9,003 | 9,003 | 0 | 2 / 7 / 15 ms |
| 3 × 500/s × 30 s | 45,003 | 45,003 | 0 | 2 / 26 / 63 ms |

**Slow consumer.** A first attempt paused the JS loop that reads the SDK's event iterator (20 s at 12 events/s, 15 s at 150 events/s). Nothing dropped, but that does not prove much: the client's `fetch` kept draining the socket, so the server never saw back-pressure. [`spike/stall.js`](spike/stall.js) instead opens `/api/event` on a raw TCP socket and stops reading it for 25 s while the 3 × 500/s run above was going:

```sh
bun spike/stall.js 25    # during: bun spike/throughput.js <tmp>/projA 3 500 30
```
```
paused reading at 1501ms after 174765 bytes
resumed at 26501ms
after resume: bytes=3740446 beatEvents=15934 serverClosed=yes at 26522ms
```

About 37,500 beats were emitted during the stall; the stalled stream got 15,934 (what fit in the kernel socket buffers plus the server queue) and was then closed. The three healthy streams in the same run got all 45,003 with 0 drops. Read in code: each subscriber has a dropping queue of 4,096 events, and an overflow fails that subscriber only (`packages/server/src/event-feed.ts`, `SubscriberCapacity = 4_096`).

At the plan's rate (2 people × 4/s = 8 events/s) a client would have to stop reading for about 8 minutes to overflow. That queue also carries OpenCode's own events (agent streaming), so the real budget during a busy turn is smaller. I did not measure that.

## 4. Per-directory rooms

**Result: FAIL. Different directories get different plugin instances. Shared state has to live in `globalThis` or `ctx.storage`.**

[`spike/rooms.js`](spike/rooms.js) joins `ada` with location `<tmp>/projA` and `bo` with `<tmp>/projB` on the same server, then reads each room:

```sh
bun spike/rooms.js <tmp>/projA <tmp>/projB
```
```
<tmp>/projA { instance: "10c3ddb7", moduleID: "127cfc95", globalID: "85ebd8b0", storageEntries: 4, members: [ "ada" ] }
<tmp>/projB { instance: "08e2e59b", moduleID: "390e7977", globalID: "85ebd8b0", storageEntries: 4, members: [ "bo" ] }
```

- `instance` (made in `setup`) differs: one plugin instance per location.
- `moduleID` (a module-level constant) differs: the module itself is loaded again per location, so module-level maps are not shared either.
- `globalID` (`globalThis.__togetherSpike ??= ...`) is the same: one process.
- `storageEntries` is the same and counts joins from both directories: `ctx.storage` is per plugin, not per location.

Other facts from the same runs:

- The plugin loads lazily per location. The first RPC to a new location returned `RPC is unavailable: together` (HTTP 400) until it loaded, then worked. Clients must retry.
- Each instance opens its own listeners (check 6), so a gateway must be started once per process, not once per instance.
- Every `/api/event` stream gets `rpc.together.*` events from every location. Each event carries `location.directory`.
- Editing the plugin file hot-reloads every instance, which wipes in-memory rooms.

**Recommendation.** Key a room by OpenCode session ID, as the plan proposes. Keep volatile presence in one process-wide map on `globalThis`, keyed by room, and chat history in `ctx.storage` under `chat/<roomID>/`. Put the room key in every RPC input and every event payload, and have clients filter on it. Have clients send the session's own location (as `opencode-agent-meetup` does with `ctx.data.session.get(id).location`), not their working directory.

## 5. Desktop against another server

**Result: PASS, on loopback. Not tested across a network.**

```sh
echo $DISPLAY; xdpyinfo | head -3
```
```
:12
name of display:    :12
X.Org version: 21.1.16
```

Desktop 2.5.1 came from the release asset `opencode-desktop-linux-x86_64.AppImage`, extracted with `--appimage-extract` and run as `DISPLAY=:12 squashfs-root/AppRun --no-sandbox` with the throwaway `HOME`. It started its own sidecar server and opened its home screen.

The probe ([`spike/desktop/gui.cjs`](spike/desktop/gui.cjs)) is a GUI plugin installed in the **sidecar's** config `plugins/` folder. It contributes the test server through the `Server` registry (URL and password filled in at test time, never committed), waits for `ctx.servers.get(id)`, then calls `join` and `say` on that server's room through `server.client.rpc(Room)`, and subscribes to its `chat` events. The test server is a different process from Desktop's sidecar, but it is on `127.0.0.1`.

Desktop renderer log:

```
[together-spike] servers: ["sidecar","together-desktop-spike:room-host"] picked: together-desktop-spike:room-host connected: false
[together-spike] heard 🐢 Desktop: hello from Desktop
[together-spike] joined as 🐢 Desktop #61afef
[together-spike] heard 🦉 Ada: hi Desktop, can you see this?
```

A headless client on the test server, started before Desktop:

```
2026-12-11T20:44:34.873Z roster: 🦊 Desktop
2026-12-11T20:44:34.877Z chat: 🦊 Desktop: hello from Desktop
```

So RPC calls and RPC events both work from a Desktop plugin to a server that is not Desktop's own. The RPC call worked while `connected` was still `false`. Not checked: a server on another machine, TLS, or a server added through Desktop's own "add server" UI instead of a plugin-contributed entry.

## 6. Own listener

**Result: PASS under both runtimes.**

The server part opens `node:http` and `Bun.serve` (with WebSocket upgrade) on `127.0.0.1:0` in `setup` and closes them in its cleanup ([`spike/plugin/server.js`](spike/plugin/server.js), `openListeners`). [`spike/listen.js`](spike/listen.js) asks the plugin for its ports and calls them.

Compiled binary (`opencode serve`):

```
plugin runtime: bun 1.4.4 execPath: <bin>/opencode listeners: { nodeHttp: 39045, bunServe: 45683 }
node:http  -> together 10c3ddb7 via node:http
Bun.serve  -> together 10c3ddb7 via Bun.serve
WebSocket  -> echo 10c3ddb7: hello
```

OpenCode v2.5.1 from source under plain Bun (`bun install --frozen-lockfile`, then `bun run --cwd packages/cli src/index.ts serve --port 4518`):

```
plugin runtime: bun 1.4.4 execPath: <bin>/bun.exe listeners: { nodeHttp: 40021, bunServe: 43017 }
node:http  -> together c3bf976d via node:http
Bun.serve  -> together c3bf976d via Bun.serve
WebSocket  -> echo c3bf976d: hello
```

`ss -ltnp` showed the listeners owned by the `opencode` process. After hot reloads only the current instances' listeners remained, so cleanup runs.

## Slice 1 proof

Thread: two people see each other and chat through a plugin.

**Headless** ([`spike/slice1.js`](spike/slice1.js)): creates a session with one known pending input, puts Ada and Bo (each with its own event stream) in the room, chats both ways, tries a forged sender, then compares the session.

```sh
bun spike/slice1.js <tmp>/projA
```
```
Ada's roster: 🦊 Ada #e06c75 | 🐢 Bo #61afef
Bo's roster:  🦊 Ada #e06c75 | 🐢 Bo #61afef
Ada heard: ["🦊 Ada: hi Bo, want to look at the failing test?","🐢 Bo: yes, I'm on it"]
Bo heard:  ["🦊 Ada: hi Bo, want to look at the failing test?","🐢 Bo: yes, I'm on it"]
say with Ada's id but a wrong secret: {"error":"not a member"}
session before: {"messages":[],"inbox":["msg_…:synthetic:baseline note, not chat"],"context":[]}
session after:  {"messages":[],"inbox":["msg_…:synthetic:baseline note, not chat"],"context":[]}
PASS: chat did not touch the session or the model context
```

**Two TUIs.** The TUI part joins the room on start (name from `TOGETHER_NAME`, else the OS user), shows roster and chat as toasts, and adds a `/say <text>` slash command. Cam started with a token. Bo joined with the pairing-link one-liner from check 1. Ada is headless.

`/say` in slash completion, before pressing Enter:

```
┃ /say          Say something to the room
```

Bo typed `/say hi Cam, Bo joined with the pairing link` and Enter. Cam's screen:

```
┃  🦉 Bo                                 x  ┃
┃  hi Cam, Bo joined with the pairing link  ┃
```

Cam typed `/say welcome Bo` and Enter. Bo's screen:

```
┃  🦊 Cam   x  ┃
┃  welcome Bo  ┃
```

Cam's plugin log (roster and chat events as received):

```
{"roster":"🦊 Cam  🐢 Ada  🦉 Bo"}
{"chat":"🦉 Bo: hi Cam, Bo joined with the pairing link"}
{"chat":"🦊 Cam: welcome Bo"}
```

Sessions in the project before and after all TUI chat: `[]` and `[]`. The `/say` lines never became prompts.

## What this means for slice 1

**Slice 1 holds.** Roster, colour, icon and chat between TUI people work with a plugin alone, on stock 2.5.1, and chat stays off the model. Desktop can join the same room as well. Changes to the plan:

1. **Invite.** The TUI does not take a pairing link. `/invite` should print the one-line join command (`curl` + `jq` + `opencode --server`), with the link inside it, rather than a bare link. A tiny `join` helper (for example `bunx opencode-together join <link>`) would remove the `curl`/`jq` dependency. An upstream request for `--server` to accept a pairing link is worth filing, but slice 1 should not wait for it.
2. **Room state.** Do not keep the room in plugin-instance or module memory. Use a process-wide map on `globalThis` for presence and `ctx.storage` for chat, keyed by session ID, and send the session's location with every RPC.
3. **Presence expiry is not optional.** Without `leave` and heartbeat expiry, the roster kept members from closed clients (load-test bots, a restarted Desktop). The plan's 15 s expiry belongs in slice 1.
4. **Retry on first call.** The plugin loads lazily per location, so the first RPC can return `RPC is unavailable` for a moment.
5. **Install path.** The TUI part loads from the config `plugins/<name>/` folder. A path in `opencode.jsonc` loaded only the server part. `cli.json` was not tested. The README must say exactly where to install it on host and joiner machines.
6. **Event budget.** 4,096 queued events per stream, shared with OpenCode's own events. Keep presence small and throttled as planned, and resync with `snapshot` after a reconnect.

**What NJ must decide:**

1. Is a one-line shell command (needs `curl` and `jq`) an acceptable join for slice 1, or should slice 1 include a small `join` helper?
2. Room per session (as planned) or per project? The data says either works once state lives in `globalThis` or storage; the choice is product, not technical.
3. TUI typing (slice 2) depends on an undocumented field. Ship it behind a guard and file an upstream request for a documented prompt reader, or wait?
4. Desktop works against another server today. Pull a minimal Desktop roster and chat into slice 1, or keep it in slice 2?

## Not verified

- Desktop or TUI against a server on another machine, over TLS, LAN, Tailscale or a tunnel. Everything ran on `127.0.0.1`.
- Event throughput while an agent turn is streaming. No model was used.
- A TUI started from a directory that does not exist on the host. What location it sends, and so which room it lands in, is unknown.
- `cli.json` as the TUI install path.
- Desktop's own "add server" UI and pasting a pairing link into it.
