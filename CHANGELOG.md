# Changelog

All notable user-visible changes go here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

- Desktop and terminal [summary editors](docs/summary.md#editing-together) keep queued edits and selections on the intended words during concurrent typing. They retry interrupted saves, keep recovery copies across repeated session changes and ask for another review if a rejected paste changes what Enter would send. Queued replacements keep their place across separate paste retries. Edits during Send preserve a teammate’s wording when the sent text is available. Otherwise, you can copy your revision from the recovery message. Undoing a change during Send no longer duplicates the sent text.

- The project site and captioned walkthrough now flag the very early preview, explain guest access and chat summaries, and invite testing and feedback. The fox, turtle and owl return in light and dark Garden colours.

- Hosted rooms now open with the session title "Hosted room", and the host appears as "Host" in the Room roster unless `OPENCODE_TOGETHER_NAME` is set.
- Room slash commands that take arguments (`/chat`, `/invite`, `/join`, and `/room`) now run on the first Enter press in the terminal while autocomplete is open, while partial prefixes such as `/ch` keep normal completion.
- In the terminal, the **Summary** tab now frames the shared draft in a bordered **Edit together** box with distinct focused and unfocused borders, a visible block cursor while focused, and reliable line breaks via Shift+Enter, Alt+Enter, or Ctrl+J while plain Enter still sends.
- Invite dialogs in `/host` and `/invite` now report clipboard requests honestly instead of claiming the link is copied, place the Desktop link on its own delimited line separate from the terminal command. The `/invite` dialog scrolls, so the whole terminal command stays reachable in a short terminal such as 80x24, and `/join` now accepts wrapped links containing line breaks or spaces.
- Running `/invite` inside a hosted room or from the host's local session while hosting now invites into the hosted room on the network `/host` picked, and plain-HTTP invites confirm with a button instead of asking you to retype `/invite --insecure` (`/invite --insecure` still works as a shortcut).
- In a room, the terminal labels the main prompt **Message the agent** and the chat input **Message the room**, and the focused one says where Enter sends. If an agent prompt starts with a roommate's name, Enter asks whether to send it to the room instead.
- Running `/host` in the terminal now moves you into the hosted temporary session after you close the invite dialog, while `/exit` returns you to your local session with the room still open and shows "You're not in this room yet" in the Room area. Running `/host` again puts **New guest invite** first (for Funnel, tailnet, LAN, or local rooms) and separates and labels host self-join actions as "For you, the host. Not an invite."
- Formal verification now runs in Quint (`bash quint/check.sh`) across all room, summary, lifetime, edit-log, retry-evidence and Send-delivery models; the TLA+ specs and workflow were removed.
- Hosts can [enable the summary edit log per room](docs/summary.md#opt-in-to-the-summary-edit-log). Terminal editors can retry an unconfirmed edit or refresh with Ctrl+R. Send is disabled in these rooms. If an earlier Send has no receipt, the draft is read-only even after reconnecting.
- Together keeps shared drafts and Send at the [session's location](docs/summary.md#session-location). If that project is unavailable, open the session there and rejoin.
- Together [protects shared drafts during a downgrade](docs/summary.md#changing-server-versions) and [stops automatic retries of interrupted Sends](docs/summary.md#if-send-is-interrupted). Check the session before sending the text again.
- The server [broadcasts committed summary edits and supports catch-up](docs/summary.md#catch-up) with up to 64 edits in memory. After a restart, catch-up for an existing draft returns a snapshot until a new edit starts replay history.
- Clients can [save several summary ranges together](docs/summary.md) and retry with the same per-seat `seq`. The draft keeps 64 replies. Older or skipped numbers return `request_expired`. New writes with a `seq` and a base before the version horizon return `stale_base`.
- The room accepts only range edits to a shared summary. If your client sends a Yjs update, the room asks you to upgrade Together and leaves the draft unchanged. If you upgrade with a draft open, the room ignores generated text that expects an older version.

- Deleting a bot cancels the routines OpenCode can find, even after you remove its chat. If automations are off, deletion requires a record that the bot never scheduled a routine. A failed deletion keeps that record so you can retry.
- Deleting text in an older summary preserves teammates’ new edits. The room rejects conflicting insertion IDs and edits that split emoji. Repeated replacements use less storage.
- When you stop sharing a temporary room, Together removes chat agents it can identify from the room's bot records or chat memory folders. If cleanup fails, you can retry **Stop sharing**.
- The room merges edits to the same summary version in a consistent order, even when teammates type at the same spot.
- Temporary rooms keep their bots separate from the regular server's bots. Deleting a room bot leaves the regular server's chat agents intact.
- You can save and list bots over SSH even when the shell prints a startup notice that ends with a NUL byte.

- When you connect with `--server`, `/host` now asks you to open a local session before you can share a directory.
- If the terminal closes during a room summary, later summaries in that directory leave the draft alone until the server finishes or exits.

- Open a file in **Diff** to scroll through its hunks in the terminal or Desktop. Additions appear in green and removals in red.
- Open **Diff** in the terminal or Desktop to see live line counts per file, even after you move the session to another worktree between turns.

- Local Firecracker guests can fetch HTTPS URLs on named hosts through a proxy that adds bearer credentials from the host keyring. Access stays off by default.

- Open **Plan** in the terminal or Desktop to see the agent's todo list update as it works.

- In Desktop, open **Room** and select **Summary** to edit the same draft as teammates in the terminal. Press Enter on an empty draft to summarize the chat. Both apps show who sent it.

- If a Tailscale Funnel invite expires or a guest uses it, open `/host` or Desktop's **Host a room** and choose **New guest invite** to keep the same session.

- In `/host` or Desktop's **Host a room**, choose **Share beyond my network** to invite a guest over Tailscale Funnel. Funnel stays off until you confirm.

- The landing page now puts the captioned walkthrough first, with install and join instructions directly below it.
- Watch the 59-second video on the landing page to see how to host a room, invite a teammate, join, chat, and share an edited summary. It has narration, music, and captions.
- In the terminal, reopening `/summary` lists you as an editor again after your seat expires or you change your name.
- In the terminal, edit a shared chat summary with your teammates. See who has joined the draft and who sent it. Edits that arrive after the send move to a new draft.

- Run `/join <link>` in the terminal to open a shared session. Run `/exit` to return to your previous session.

- In Desktop's **Side tabs** layout, you can create, view, and delete the same bots you see in `/bots`.

- Run `/host` or choose **Host a room** in Desktop to start a temporary session and get a single-use invite link without changing your server configuration.

- Run `/invite` or choose **Invite** in Desktop's Room panel to copy a single-use link. Guests can paste the part after `#` into Desktop's **Pairing link** field. Terminal guests can paste a one-line command that uses the same link and opens the shared session.

- Use `/bots` in the terminal to create, list, and delete bots. The server saves each bot's name and job across sessions and restarts.

- Set `OPENCODE_TOGETHER_BOT_HOST` on the server to save bot names and jobs on an SSH host with a pinned host key.

- In the terminal, open a bot in `/bots` and press Enter in **Chat** to send a message. Everyone on the server can follow the reply as it arrives. Each bot keeps its conversation across restarts.

- Run `bun scripts/bot-memory.ts` to see a bot save a fact, search notes, and recall the fact after a server restart in a test session.

- In Desktop, select a bot under **Bots** to chat with it. Everyone on the server can follow the reply in Desktop or the terminal and read it after a restart.

- Run `bun scripts/bot-routines.ts` to see a scheduled prompt reach the same bot chat before and after a server restart.

- In the terminal and Desktop, bots can remember facts across restarts and manage routines. **Chat** shows which tools they call.

- Bots can post report cards in the room that requested them. Report cards accept bot names up to 24 characters long. The short ID stays visible even in a narrow terminal pane. Read the full reports on the bot's **Reports** tab in the terminal or Desktop.

- The SSH backend can run bot VMs on a remote KVM host with a pinned host key, transfer project tar archives, and stream command output before the exit status.

- Ask a bot to save or revise a skill for its next run. **Chat** shows each `skill_write` call. Duplicate YAML keys leave the saved skill intact. The terminal and Desktop show the bot's skills or tell you if the server lacks skill support.
- The landing page's Desktop clip now has narration, quiet background music and captions, and the page calls the planned features “Planned”.
- Project started. Nothing is released yet.
- The plugin's server part keeps a room per OpenCode session: people can join, see a roster with name, colour and icon, and chat. Chat never reaches the model. There is no UI yet.
- OpenCode Desktop shows the room's roster and chat. A "in the room" pill above the composer opens the people in the session you are looking at, with their icon, initial and name, and a box to chat. It works with a room hosted on another server.
- The terminal UI shows who is in the session's room in the sidebar and adds a chat panel. Labels show an initial and name, with a word or number to distinguish people who share a name. `/room` lists the room and `/room name <name>` changes your name; `/chat` opens the panel and `/chat <message>` sends. Set your name with `OPENCODE_TOGETHER_NAME`.
- CI model-checks the room protocol with TLA+, so a change that shows an expired member, lets chat reach the session or breaks the chat cap fails the build. Run it locally with `tla/check.sh`.
- CI drives the real terminal UI with [Bombadil](https://github.com/antithesishq/bombadil) and fails, showing the screen, when you drop out of the roster, sent chat does not show in the chat panel or lands in the prompt or transcript, or an error appears. Run it locally with `bombadil/check.sh`.
- Tests: property tests with Hegel check presence expiry, chat retention, the palette and name cleaning on generated inputs, and run in CI with the rest of the tests.
- The Micro-VM job grants a bot access to read, write, patch, and run scripts on a project copy in Firecracker. It checks that directories stay private, scripts keep their execute bits, and host files stay unchanged.
- Bots can still read a project when a name contains a colon or backslash. The VM skips those entries and tells the bot. `vm_patch` leaves non-UTF-8 files unchanged and reports an error.
- Fixed: with more chat than fits in the terminal UI's chat panel, the people in the room disappeared from the panel, leaving only the "Room" heading.
- Fixed: in a room of more than 8 people a newcomer could get an icon someone else already had while another was free, and chat sent in the same millisecond could show out of order.
- Fixed: in the terminal UI's chat panel, a crowded room or a long chat history could push the messages or the input off screen. The roster now takes at most 40% of the panel and scrolls, with you listed first, and the messages and input keep the rows that are left.
- The terminal UI has `/invite`. It shows one line for the host to send to a teammate, who pastes it to join the room from their own machine without typing a password (they need `curl` and `jq`). The line works once, within 5 minutes, and anyone who joins with it has the host's full access. The README has an install and join guide.
- Added a landing page for OpenCode Together with Desktop and terminal room chat previews, supported features, and an install link.
- `/invite` no longer makes a line on a plain `http://` address that's public or that it can't tell is private, because the token would cross the internet unencrypted. Run `/invite --insecure` to make it anyway. `https://`, this machine, local network, Tailscale and other private addresses work as before.
- The terminal UI has `/summary`: a separate model summarizes the room chat, you edit the summary, and Enter sends only your edited text to the agent. The raw chat never reaches the coding agent. Choose the model with the `summaryModel` option; a local model works.
- `/invite` can hand out the https address of a reverse proxy in front of the server: set `OPENCODE_TOGETHER_PUBLIC_URL`, for example to `https://opencode.example.com`. An address that is not just a scheme, host and optional port makes no line and says why.
- Clearer wording for `/summary` in the terminal UI: the palette description follows the order of the steps, the error toast says nothing was sent and gives the reason, and the temporary summarizer session is titled "Room summary (temporary)" in the session list.
- Desktop now docks chat in a pinned Room tab with unread counts, a draft for each session and a separate view on narrow screens.
- Fixed: OpenCode Desktop now shows chat sent in the same millisecond in the order it was sent, as the terminal UI does.
- The terminal UI docks room chat beside the session and opens it full screen on narrow terminals. Ctrl+Alt+R toggles chat and Ctrl+Alt+M focuses a draft for the room. If a draft fails to save, you can reopen the pane and keep typing until you close OpenCode.
- Room now has Chat, Summary, Plan, and Diff tabs in both apps. In the terminal, review and edit a chat summary beside the session.
