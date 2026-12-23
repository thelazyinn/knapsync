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

`recording.ts` and `triggers.ts` note what changed, `pack.ts` turns it into changes, `folder.ts` and `files.ts` write them, `read.ts` and `apply.ts` take in the others', `questions.ts` asks the user and applies the answer, and `sync.ts` runs these one round at a time.

- **A missing, damaged or old file says nothing.** It is tried again, and never counts as a delete.
- **Changes don't wait for files**, and a file that can't be stored has its own retry, so it never makes a round list again. Files move beside them, several at a time. A few small ones go first; otherwise a change can arrive before its file, which stays wanted until someone has stored it.
- **A crash at any point loses nothing:** local state moves on only after storage was written. A number that no stored file holds is never kept, because readers stop at a gap.
- **`base` leaves out a row only when its writer has a folder of its own in the storage** and wasn't removed.
- **Nothing is half applied.** A table or column the app doesn't know keeps the change waiting for an update, and a row waits for the row it points at.
- **A removed device can still read the old space**, so nothing is written there once it is marked as moved.
- **A newer write never carries an older time** than the one it replaces, whatever the clocks say.
- Only `keys.ts` touches encryption, and no readable text or unscrambled file name goes to storage.

`relay/client.ts` keeps the connection to a room, and `relay/live.ts` holds what devices say through it. The folder `relay/` at the top is the server: it needs nothing outside itself, because Cloudflare's deploy button copies only that folder.

- **The relay is only a shortcut.** A change is saved to storage first, then sent. It never fills a new device, carries files or is waited for.
- **Whoever can read the storage and open the code is in.** There is no step to allow a device. `allowed` is still written for versions before 0.4. Every message is encrypted with the code's key.
- **A shared limit is spent carefully.** Between full listings a device asks only about the files it knows. After a `busy` answer it waits a random part of the time, and doesn't list again.
- **`passphrase.ts` is the only place a code is locked with a passphrase**, or written without one. A passphrase is NFKC-normalised and trimmed, the rounds are written into the bytes and capped on reading, and a wrong passphrase throws `PassphraseError`, never garbage.
- **The Drive adapter keeps the folder in memory and reads its change feed.** A listing never answers "same" for a read; only a fresh check does. A name missing from a listing under 30 seconds old is created without a lookup.
- **The room's name needs the storage too** (a random file there), so that someone with only the code can't listen.
- **`relay/src/messages.ts` and `src/relay/messages.ts` are the same file.** A test compares them.

`storage/` holds the adapters. `tests/servers/` are pretend WebDAV and S3 servers that misbehave on request; an adapter passes `STORAGE_CHECKS` against them.

## The conflict rules (`src/settle.ts`)

These must stay true. `tests/settle.test.ts` checks them with random devices, and `tests/conflicts.test.ts` checks them through real databases and files.

- Devices that have synced and answered everything hold the same content, and so does a device that joins later.
- A device never loses a change the other side hasn't seen without being asked. A change the answering device saw and chose against is replaced without a question, and the app is told (`replaced`). `switchTo` is the only place that applies or takes back changes, and it throws if an unseen change would be lost.
- Deleting wins without a question, and a deleted item's id is never used again.
- A question survives the other side writing more: every version waiting is kept, not only the newest change.
- A choice the rules make by themselves is sent to the other devices, or a device that joins later never learns it.
- An answer is always a new change, even when it repeats no row.
- An answer says which question it is for. One that has changed since is not applied.
- The rows of one change can arrive in parts, from different files, and are merged.
- A device sends rows again when taking a change back puts an earlier one of its own in place.
- Old values are cleared once every device has the change. Which changes were made is kept, and a row that can't be put back is saved as a new change.

After changing a rule, or how files are written or merged, also run the random tests with many more seeds than CI does: `KNAPSYNC_RUNS=2000 pnpm vitest run tests/conflicts.test.ts`.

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
