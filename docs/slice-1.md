# Slice 1: roster, chat and invite

Status: frozen. Changes after freeze go in a follow-up, not in this file.

## The outcome

Two people can sit in one OpenCode session from two machines, see each other in a roster with a colour and an icon, chat without the chat reaching the model, and the second person can join with one pasted command and no typed password.

Works with OpenCode V2 on the terminal UI. The Desktop app gets a minimal roster and chat. Typing indicators, browser guest links and roles are not part of this slice.

## Who is in the room

- A room is one OpenCode session. Everyone connected to the same session is in the same room.
- A person joins when their client connects. They leave when they quit, or when we have not heard from them for 15 seconds.
- Each client sends a heartbeat every 5 seconds. Members past 15 seconds of silence drop off the roster for everyone.
- A client that reconnects gets a fresh roster snapshot and carries on.
- A person's name is whatever their client says. We do not verify it. Names are trimmed, limited to 24 characters, and have control characters removed. A missing name becomes "Guest" plus a number.
- Room state must survive OpenCode loading the plugin more than once. Separate project directories get separate plugin instances, so live presence is kept once per process and chat history is kept in the plugin's own storage, never in module memory.
- The first call to a freshly loaded plugin can fail for a moment. Clients retry a few times before showing an error.

## Colour and icon

- Each member gets one colour and one icon from a fixed palette of at least 8, in join order. A colour is free again when its member leaves.
- Colour is never the only cue. Every member also has an icon and their initial.
- Text colours have at least 4.5:1 contrast against the dark and the light terminal backgrounds we support, and any other coloured mark has at least 3:1. A test checks the palette.

## Chat

- Chat is between people. It is never written into the session and never sent to the model.
- Messages are limited to 2,000 characters.
- The host keeps at most 500 messages per room and drops anything older than 7 days, whichever limit hits first.
- A joiner sees recent history when they join, then new messages as they arrive.
- Chat stays on the host's machine. There is no relay and no external service.

## Invite

- `/invite` asks OpenCode for a fresh one-time pairing link (valid 5 minutes) and prints one line the host can paste to a teammate.
- The line redeems the link and starts the terminal UI against the host, with the session token passed in the `OPENCODE_PASSWORD` environment variable. Nobody types a password.
- The token itself is never printed, logged, stored in chat or written to a file. The link is shown once, on the host's screen only.
- The joiner needs `curl` and `jq`. The README says so.
- Anyone who joins this way has the same access as the host, because OpenCode has no lower role. The README and the `/invite` output say so in plain words.

## Install

- The README says exactly where the plugin goes on the host and on a joiner's machine, and which parts load where. The terminal UI part loads from the plugin folder in the OpenCode config directory.
- Desktop loads its part from the same package.

## Out of scope for slice 1

- Typing indicators and "who is looking at what" (slice 2).
- Browser guest links, read-only roles and a gateway (slices 3 and 4).
- A `join` helper program that replaces the shell line.
- Showing another person's text cursor.
- Any hosted relay.

## Acceptance checks

1. Two clients on one `opencode serve` appear in each other's roster with name, colour and icon. When one quits, it leaves the roster within 15 seconds.
2. A chat message from one shows on the other. The session's message list and model context are unchanged afterwards.
3. After 500 messages, the oldest are dropped. Messages older than 7 days are dropped.
4. A client in a different project directory, in the same session, sees the same roster and chat.
5. `/invite` output contains a working join command. Running it on a second machine opens the terminal UI connected to the host with no password prompt. The same link fails the second time.
6. The token appears nowhere in host logs, plugin storage, chat or the `/invite` output.
7. The palette test passes: 8 or more distinct entries, contrast met, every entry has an icon and initial.
8. Desktop shows the roster and chat for a room hosted on another server.
9. CI runs lint and tests on every pull request with no secrets.
