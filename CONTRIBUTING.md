# Contributing

Thanks for helping. This project is early, so please open an issue before a large change.

## Ready to merge

A pull request is ready when all of these are true:

- Lint passes with zero new warnings (`bun run lint`, CI `lint` job).
- Complexity check passes with no new or regressed over-threshold functions (`bun run complexity`, CI `complexity` job).
- Unit tests pass (`bun test test/`, CI `test` job).
- Property and formal verification checks pass (`bun run test:property`, CI `property` job, and the Quint workflows: `quint-room`, `quint-lifetime`, `quint-delivery`, `quint-summary-draft`, `quint-jupiter`).
- Every review finding from Devin Review is fixed or answered with a reason.
- All other required CI workflows are green, and the branch is up to date with `main`.
- Docs are still true for someone who has never seen the project.
- User-visible changes have a line in [CHANGELOG.md](CHANGELOG.md).
- The branch is named `nes-<n>-short-slug`, or `docs/<slug>` for docs-only changes.
- Titles and commit messages carry no ticket IDs.

## Run the checks before you push

Turn on the repo hooks once per clone:

```sh
git config core.hooksPath .githooks
```

`bun run check` runs the local CI checks: dependency install from the lockfile, vendor check, desktop build diff, lint, complexity, unit tests and property tests. The pre-push hook runs the same command on each commit being pushed, in a temporary worktree, so a broken push stops before it leaves your machine.

To skip the hook once, run `SKIP_CHECK=1 git push`.

## Keep it public

Everything in this repo is public. Do not commit secrets, local paths, hostnames, email addresses or links to private trackers or chats.

## Test the micro-VM

From the repo root, run `bun install --frozen-lockfile`.
For a real guest, use x86-64 Linux with read and write access to `/dev/kvm`, Python 3 and Go 1.24 or newer.
Run `python3 scripts/vm-image.py` to verify the pinned Firecracker, Linux and BusyBox downloads with SHA-256 and build the image.
Use only trusted guest code. Firecracker runs without a jailer.

Run `bun test test/vm.test.ts tests/property/vm.test.ts`.
A `no KVM` skip means the device is missing or inaccessible. The fake backend still runs. CI requires a real boot.
