# Bombadil checks for the terminal UI

[Bombadil](https://github.com/antithesishq/bombadil) drives a real OpenCode terminal UI with this plugin loaded. It sends chat, opens and closes the chat panel, opens `/room` and types into the prompt, and checks the room rules on every screen it sees. CI runs it on every pull request (`.github/workflows/bombadil.yml`).

The rules are the exported properties in [`specification.ts`](specification.ts):

| Property                                | What it checks                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `tabsInOrder`                           | The room shows Chat, Summary, Plan, and Diff in order and marks the selected view.                        |
| `selectedTabShowsItsContent`            | Alt+2 through Alt+4 show the selected view and hide the chat composer.                                    |
| `localPersonAlwaysInRoster`             | Once the room has joined, the roster lists you with your initial, name and "(you)".                       |
| `roomShowsConnectingOrPeople`           | While the room loads it says "Connecting to the room…"; after that it lists people, never an error.       |
| `roomAlwaysOnScreen`                    | Once OpenCode is ready, the room is in the sidebar or chat panel unless a dialog covers it.               |
| `roomJoinsWithin45Seconds`              | The plugin loads and you join the room.                                                                   |
| `roomCanClose`                          | Chat opens and closes again with the local member visible in the sidebar.                                 |
| `sentChatShowsInChatPanel`              | A message you send shows in the chat panel within 10 seconds.                                             |
| `openChatPanelKeepsMeAndInputOnScreen`  | An open chat panel lists you and shows where to write, however many people are in the room.               |
| `chatReachesThePanelWithin60Seconds`    | The run opens the chat panel and a message reaches it, so the chat checks are not met by sending nothing. |
| `sentChatStaysOutOfPromptAndTranscript` | Sent chat text leaves the prompt box and never shows in the agent transcript.                             |
| `seededTranscriptLineShows`             | The transcript line the launcher seeds is on screen, so the check above reads the real transcript.        |
| `noErrorOrCrashScreen`                  | No red error toast and no crash text.                                                                     |
| `exitSuccess`, `noReplacementChars`     | Bombadil's defaults: the UI never exits with an error and never prints broken UTF-8.                      |

## Run it locally

You need [Bun](https://bun.sh) 1.4.4 and OpenCode 2.5.1 (`npm install --global @opencode/cli@2.5.1`).

```sh
bun install
(cd bombadil && bun install)
bombadil/check.sh                # explores for 2 minutes
TIME_LIMIT=30s bombadil/check.sh # shorter
ROWS=12 OTHERS=7 TIME_LIMIT=1m bombadil/check.sh # 8 people in a 12-row terminal
```

`ROWS` sets the terminal height (45 by default). `OTHERS` seats that many more people in the room before the UI opens, so the chat panel starts crowded. CI runs both: the default terminal, then the short crowded one.

[`launch.ts`](launch.ts) is the program Bombadil drives. It starts a throwaway `opencode serve` on 127.0.0.1 with a random password, temporary home and config folders, this checkout installed as the config plugin `together`, and no model provider, so nothing typed can reach a model. It creates a session, then opens the terminal UI on it as "Bombadil". Everything is stopped and deleted when the run ends. It does not use your own OpenCode config or background service.

## Read a failure

`check.sh` prints the property that failed, the values the specification read from the screen, and the screen itself. In CI that is the job log of the "Bombadil explores the terminal UI" step. For the rest, download the `bombadil-output` artifact; it has the trace and `run.log`, the list of actions Bombadil took.

```sh
B=bombadil/node_modules/.bin/bombadil
$B trace output/trace --screen            # every state with its screen
$B trace output/trace --screen --state 40..50
```

Each run explores differently; Bombadil has no seed option. To replay a failing run's actions against your checkout:

```sh
OUT=/tmp/replay bombadil/check.sh --reproduce output/trace
```

Replays depend on timing, so one can diverge, and Bombadil then stops with an error.
