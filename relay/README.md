# knapsync relay

A small server that makes [knapsync](../README.md) quicker. While two or more of your devices are open,
it passes their changes between them in about a second. It also fills a new device from one that is
already set up.

It is optional. Without it, devices sync through your storage alone.

## Put it on your own Cloudflare account

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/thelazyinn/knapsync/tree/main/relay)

Or from this folder:

```sh
pnpm install
pnpm exec wrangler login
pnpm deploy
```

Then give the app the address that is printed. The free plan is enough for one person many times over.

## What it can see

Devices encrypt everything with a key made from your sync code before sending it. The relay sees a
room id, internet addresses, times and message sizes. It stores nothing and has no accounts.

A room's name is made from your sync code and a random file in your storage, so someone who only has
the code can't find your room. Anyone who does know a room id can join and send noise into it, but
can't read or forge anything.

## Limits

| | |
| :--- | :--- |
| Devices in a room | 8 |
| One message | 2 MB |
| Messages from one device | 400 in 10 seconds |
| Data from one device | 96 MB in 10 seconds |

## Working on it

`pnpm dev` runs it on this computer, at `ws://localhost:8787`. `pnpm test` runs it in Cloudflare's
local runtime.

This folder needs nothing outside itself, because Cloudflare's button copies only the folder.
`src/messages.ts` is also kept in knapsync's `src/relay/`; a test keeps the two the same.
