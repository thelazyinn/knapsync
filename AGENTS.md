# AGENTS.md — knapsync

Encrypted sync for SQLite apps. Public and MIT licensed.

## Rules

- **It knows nothing about any app.** Tables, rows, items, files and devices only. Ask of every line: would a notes app or a budget app need this too?
- **SQLite only, and only what a real app uses.** No options added "for others".
- **One runtime dependency is allowed: `fflate`.** Ask before adding any other. Nothing from `@thelazyinn/*`.
- **Runs in browsers.** No `node:*` imports in `src/`. Tests may use them.
- **Tests** use no network and no sleeps. Random tests use fixed seeds.
- Imports inside `src/` end in `.js`.

## The layers

`recording.ts` and `triggers.ts` note what changed, `pack.ts` turns it into changes, `folder.ts` and `files.ts` write them, `read.ts` and `apply.ts` take in the others', and `sync.ts` runs these one round at a time.

- **A missing, damaged or old file says nothing.** It is tried again, and never counts as a delete.
- **A file is stored before the change that uses it.**
- **A crash at any point loses nothing:** local state moves on only after storage was written.
- Only `keys.ts` touches encryption, and no readable text or unscrambled file name goes to storage.

## The conflict rules (`src/settle.ts`)

These must stay true. `tests/settle.test.ts` checks them with random devices.

- Devices that have synced and answered everything hold the same content, and so does a device that joins later.
- A device never loses its own change without being asked. `switchTo` is the only place that applies or takes back changes, and it throws if this would happen.
- Deleting wins without a question, and a deleted item's id is never used again.
- A question survives the other side writing more: it rides on `asks`, not on the newest change alone.
- A choice the rules make by themselves is sent to the other devices, or a device that joins later never learns it.
- An answer is always a new change, even when it repeats no row.

After changing a rule, also run the random test with many more seeds than CI does.

Only "ask" and "keep both" exist. "Newest wins", things that may come back under the same id, and settings that go back to a default aren't written yet.

## Commands

| Need | Run |
| :--- | :--- |
| Everything CI runs | `pnpm verify` |
| Tests | `pnpm test` |
| Lint and format | `pnpm format` |

`pnpm-lock.yaml` here is only for working on knapsync by itself. Inside an app's workspace, the app's lockfile counts.

## Using it from a checkout

The package's `knapsync-source` condition points at `src/`, so an app can run it without building first.

The Lazy Inn uses this repository as a git submodule. Push here first, then commit the new link there.
