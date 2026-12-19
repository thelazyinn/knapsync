// Runs the relay in Cloudflare's local runtime.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createTestHarness } from "wrangler";

process.env.WRANGLER_SEND_METRICS = "false";
process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";

const server = createTestHarness({ workers: [{ configPath: "./wrangler.jsonc" }] });
let origin;

before(async () => {
  const { url } = await server.listen();
  origin = url.href.replace(/^http/, "ws").replace(/\/$/, "");
});
after(() => server.close());

const room = () => randomBytes(16).toString("hex");

/** A connection that keeps what arrives until it is asked for. */
function connect(id) {
  const ws = new WebSocket(`${origin}/room/${id}`);
  ws.binaryType = "arraybuffer";
  const queue = [];
  const waiting = [];
  const push = (value) => (waiting.length > 0 ? waiting.shift()(value) : queue.push(value));
  ws.onmessage = ({ data }) =>
    push(typeof data === "string" ? data : new TextDecoder().decode(data));
  ws.onclose = ({ code }) => push({ closed: code });
  const next = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => waiting.push(resolve));
  return {
    ws,
    next,
    peers: async () => JSON.parse(await next()).peers,
    send: (text) => ws.send(new TextEncoder().encode(text)),
  };
}

async function pair(id = room()) {
  const a = connect(id);
  assert.equal(await a.peers(), 0);
  const b = connect(id);
  assert.equal(await b.peers(), 1);
  assert.equal(await a.peers(), 1);
  return { id, a, b };
}

test("tells each device how many others are there, and its version", async () => {
  const id = room();
  const a = connect(id);
  assert.deepEqual(JSON.parse(await a.next()), { type: "room", version: 1, peers: 0 });
  const b = connect(id);
  assert.equal(await b.peers(), 1);
  assert.equal(await a.peers(), 1);
  b.ws.close();
  assert.equal(await a.peers(), 0);
});

test("passes a message to the others and not back", async () => {
  const { a, b } = await pair();
  a.send("first");
  b.send("second");
  assert.equal(await b.next(), "first");
  assert.equal(await a.next(), "second");
});

test("keeps rooms apart", async () => {
  const one = await pair();
  const other = await pair();
  one.a.send("for one");
  other.a.send("for the other");
  assert.equal(await one.b.next(), "for one");
  assert.equal(await other.b.next(), "for the other");
});

test("answers a ping itself", async () => {
  const { a } = await pair();
  a.ws.send("ping");
  assert.equal(await a.next(), "pong");
});

test("still works after the room has slept", async () => {
  const { id, a, b } = await pair();
  await server.getWorker().evictDurableObject("ROOMS", { name: id, webSockets: "hibernate" });
  a.send("after sleeping");
  assert.equal(await b.next(), "after sleeping");
  b.ws.close();
  assert.equal(await a.peers(), 0);
});

test("refuses what is not a room", async () => {
  for (const path of ["/room/abc", `/room/${room()}x`, "/elsewhere"]) {
    assert.equal((await server.fetch(path)).status, 404, path);
  }
  assert.equal((await server.fetch(`/room/${room()}`)).status, 426);
});

test("closes a connection that sends too much at once", async () => {
  const { a, b } = await pair();
  a.ws.send(new Uint8Array(2 * 1024 * 1024 + 1));
  assert.deepEqual(await a.next(), { closed: 1009 });
  assert.equal(await b.peers(), 0);
});

test("closes a connection that sends too fast", async () => {
  const { a } = await pair();
  for (let i = 0; i <= 400; i++) a.send("again");
  assert.deepEqual(await a.next(), { closed: 4002 });
});

test("turns away one device too many", async () => {
  const id = room();
  const inside = [];
  for (let i = 0; i < 8; i++) {
    inside.push(connect(id));
    assert.equal(await inside[i].peers(), i);
  }
  const extra = connect(id);
  assert.deepEqual(await extra.next(), { closed: 4001 });
});
