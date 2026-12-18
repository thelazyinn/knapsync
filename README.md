# knapsync

Encrypted sync for SQLite apps, through storage your users already have. It asks before replacing anything.

> **Early. Don't rely on it yet.** Devices can record, encrypt and sync changes, ask about conflicts and remove a lost device, through a storage kept in memory for tests. No real storage service works yet. Everything may change, including the file format.

## The idea

- **No server of yours holds user data.** Changes are saved to the user's own storage. WebDAV, S3 and Google Drive are planned first, and other services can be added.
- **Encrypted on the device.** The storage service only sees unreadable files.
- **It asks.** When two devices changed the same thing, the user chooses. Nothing is overwritten silently.
- **Fast when devices are open together.** An optional relay passes encrypted changes between them and keeps nothing. You can run your own.
- **Files too.** Pictures, sounds or anything else.

## How it will work

You describe your data once: which tables sync, what counts as one item, and what happens when two devices changed it.

| Rule | Good for |
|---|---|
| Ask the user | Documents, settings |
| Ask, and allow keeping both | Long texts, conversations |
| Newest wins | Things where nothing can be lost, such as a reading position |
| Never conflicts | Logs, where entries are only added |

knapsync notices changes, encrypts and sends them, finds conflicts, and hands your app the question. Your app draws the screen.

## Using it

```ts
const sync = createSync({ database, files, kinds, fileTable });
await sync.setUp("My laptop"); // starts noting changes
sync.connect(storage, await keysFromCode(code));
await sync.round();
```

`sync.questions()` lists what the user has to decide and `sync.answer()` applies the choice.

`database` runs SQL in one transaction, `files` keeps your app's files by fingerprint, and `storage` can list, read, write and delete. To add a service, write a `SyncStorage` and run `STORAGE_CHECKS` from `knapsync/testing` against it.

## What it won't do

- Merge two versions of a text by itself, or support several people typing in one document at once.
- Work with databases other than SQLite, at least at first.

## Working on it

You need Node 22 or newer and pnpm 10.

```bash
pnpm install
pnpm verify
```

The conflict rules are in [`src/settle.ts`](src/settle.ts). Their test runs thousands of random edits, deletes, syncs and answers on pretend devices, and checks that they end up the same.

## Who is building it

knapsync is made for [The Lazy Inn](https://thelazyinn.app), a local-first roleplay app, and has to prove itself there before its first release.

## License

[MIT](LICENSE)
