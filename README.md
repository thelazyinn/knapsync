# knapsync

Encrypted sync for SQLite apps, through storage your users already have. It asks before replacing anything.

> **Early. Don't rely on it yet.** Devices can record, encrypt and sync changes, ask about conflicts and remove a lost device. Google Drive, WebDAV and S3 are built in, tested mostly against pretend servers so far. The relay is tested in Cloudflare's local runtime only. Everything may change, including the file format.

## The idea

- **No server of yours holds user data.** Changes are saved to the user's own storage. Google Drive, WebDAV and S3 work now, and other services can be added.
- **Encrypted on the device.** The storage service only sees unreadable files.
- **It asks.** When two devices changed the same thing, the user chooses. Once they have chosen, the other devices take that answer and say so.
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

### Storage that comes with it

```ts
import { s3Storage } from "knapsync/s3";
import { basicAuth, webdavStorage } from "knapsync/webdav";

const dav = webdavStorage({ url, fetch: basicAuth(name, password, fetch) });
const s3 = s3Storage({ endpoint, bucket, region, fetch: signedFetch(keys, fetch) });
```

Both take the `fetch` to use, so your app decides where passwords live: `signedFetch` adds the S3 signature (`signS3` is exported too). A browser can use S3 when the bucket's CORS settings allow your site, with `Authorization` named among the allowed headers or `*` as AWS treats it. Most WebDAV services refuse requests from web pages.

### The relay

A code made with `newCode("relay.example.com")` carries a relay's address, and every device that types the code uses it. While another device is in the room, each change also goes through the relay, right after it was saved to storage. New devices read everything from storage. Without a relay, or with it down, everything still arrives, only later.

`listen(true)` joins the room even when no other device is known, for a screen where a new device is expected, and `listen(false)` leaves it again.

Call `wake()` and then `round()` when the internet is back or the app is opened again. Otherwise the next try waits for its turn, which can take up to five minutes after a long time offline.

The relay itself is in [`relay/`](relay/), ready to put on your own Cloudflare account.

### Keeping the code in storage

`wrapCode(code, passphrase)` locks a code with a passphrase (PBKDF2 and AES-GCM) into bytes an app can leave in the storage, and `unwrapCode(bytes, passphrase)` opens them, or throws `PassphraseError`. A new device then needs only the storage sign-in and the passphrase.

## What it won't do

- Merge two versions of a text by itself, or support several people typing in one document at once.
- Work with databases other than SQLite, at least at first.

## Working on it

You need Node 22 or newer and pnpm 10.

```bash
pnpm install
pnpm --dir relay install
pnpm verify
```

The conflict rules are in [`src/settle.ts`](src/settle.ts). Their test runs thousands of random edits, deletes, syncs and answers on pretend devices, and checks that they end up the same.

## Who is building it

knapsync is made for [The Lazy Inn](https://thelazyinn.app), a local-first roleplay app, and has to prove itself there before its first release.

## License

[MIT](LICENSE)
