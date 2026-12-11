# OpenCode Together

A plugin for [OpenCode](https://opencode.ai) that makes one OpenCode server feel like a shared room. Pair with a teammate, or run an agent session with a few people at once.

**Status: early.** The server part keeps a room per session, with a roster and chat that clients reach over OpenCode's plugin RPC. The terminal UI shows the roster in the session sidebar and has a chat panel (`/room`, `/chat`). The OpenCode Desktop app can show the roster and chat. There is no `/invite` and no install guide yet, so it is not ready for general use.

## What it will do

OpenCode is server-first: several clients can connect to one `opencode serve`. This plugin adds the people part.

- **See who is in the room.** Each person gets a colour and an icon (never colour alone), so you can tell who is who.
- **Chat with each other.** Chat stays on the host's machine and is never sent to the model.
- **See who is typing** and what they are looking at.
- **Join without typing a password.** An `/invite` command turns OpenCode's own short-lived pairing link into something you can paste to a teammate.

## Planned slices

Each slice should be something two real people can use.

1. **Roster, chat and invite.** Two teammates on the terminal UI or Desktop app see each other, chat, and join with `/invite`.
2. **Typing and attention.** "Sam is typing…" and who is looking at which session.
3. **Guest links.** A browser page with no install and no password: roster, chat and a read-only live view. The host can revoke a link.
4. **Guest drivers.** Guests the host approves can send prompts, and the host approves risky actions.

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
