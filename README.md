# knapsync

Encrypted sync for SQLite apps, through storage your users already have. It asks before replacing anything.

> **Early. Don't rely on it yet.** There is no code here so far. The design is done and building starts now. Everything may change, including the file format.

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

## What it won't do

- Merge two versions of a text by itself, or support several people typing in one document at once.
- Work with databases other than SQLite, at least at first.

## Who is building it

knapsync is made for [The Lazy Inn](https://thelazyinn.app), a local-first roleplay app, and has to prove itself there before its first release.

## License

[MIT](LICENSE)
