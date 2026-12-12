# Changelog

All notable user-visible changes go here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

- Project started. Nothing is released yet.
- The plugin's server part keeps a room per OpenCode session: people can join, see a roster with name, colour and icon, and chat. Chat never reaches the model. There is no UI yet.
- OpenCode Desktop shows the room's roster and chat. A "in the room" pill above the composer opens the people in the session you are looking at, with their icon, initial and name, and a box to chat. It works with a room hosted on another server.
- The terminal UI shows who is in the session's room in the sidebar (icon, initial and name, with colour as an extra cue) and adds a chat panel. `/room` lists the room and `/room name <name>` changes your name; `/chat` opens the panel and `/chat <message>` sends. Set your name with `OPENCODE_TOGETHER_NAME`.
- CI model-checks the room protocol with TLA+, so a change that shows an expired member, lets chat reach the session or breaks the chat cap fails the build. Run it locally with `tla/check.sh`.
- Tests: property tests with Hegel check presence expiry, chat retention, the palette and name cleaning on generated inputs, and run in CI with the rest of the tests.
- Fixed: with more chat than fits in the terminal UI's chat panel, the people in the room disappeared from the panel, leaving only the "Room" heading.
- Fixed: in a room of more than 8 people a newcomer could get an icon someone else already had while another was free, and chat sent in the same millisecond could show out of order.
<<<<<<< HEAD
- Added a landing page for OpenCode Together with Desktop and terminal room chat previews, supported features, and an install link.
=======
- The terminal UI has `/invite`. It shows one line for the host to send to a teammate, who pastes it to join the room from their own machine without typing a password (they need `curl` and `jq`). The line works once, within 5 minutes, and anyone who joins with it has the host's full access. The README has an install and join guide.
>>>>>>> origin/main
