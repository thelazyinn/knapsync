/**
 * What devices say to each other through a relay: what their folder holds, as soon as it changes,
 * and everything they have, to fill a new device. All of it is encrypted like a file in storage.
 */
import { type Connected, type Fill, readState, type State, saveState } from "../context.js";
import type { SqlStatement } from "../database.js";
import { partsOf, storeFile, uploadFiles } from "../files.js";
import { baseEntries, currentRecent, itemNames, type News } from "../folder.js";
import { type Entry, FILE_PART, type Recent } from "../format.js";
import type { Keys } from "../keys.js";
import { busyItems } from "../pack.js";
import { coveredStatements, heldStatement, takeRecent } from "../read.js";
import {
  connectRelay,
  PIECE,
  type Relay,
  type RelayState,
  roomUrl,
  type SetTimer,
  type Socket,
} from "./client.js";

/** How long to wait for an answer before asking again. */
const ASK_AGAIN = 30_000;
/** How long after the room changes the device that was sending has to be heard from again. */
const SWITCH_AFTER = 15_000;
type Body =
  | { type: "hello" }
  | { type: "recent"; recent: Recent; isFilling: boolean }
  | { type: "want"; to: string; after: string | null }
  | {
      type: "items";
      to: string;
      after: string | null;
      next: string | null;
      entries: Entry[];
      done: number;
      total: number;
      seq: number;
      lastChange: number;
      /** For each other device, how far what is sent reaches. */
      seen: Record<string, number>;
    }
  | { type: "wantFile"; to: string; hash: string; part: number }
  | { type: "file"; to: string; hash: string; part: number; isMissing: boolean };

type Message = Body & { from: string };
type Arrived = { message: Message; bytes: Uint8Array<ArrayBuffer> };

const utf8 = new TextEncoder();
/** Files are compressed already, so their messages are sealed like files. */
const pathOf = (space: string, kind: number) => `${space}/${kind === 1 ? "files/" : ""}relay`;

async function seal(keys: Keys, message: Message, bytes?: Uint8Array): Promise<Uint8Array> {
  const header = utf8.encode(JSON.stringify(message));
  const plain = new Uint8Array(4 + header.length + (bytes?.length ?? 0));
  new DataView(plain.buffer).setUint32(0, header.length);
  plain.set(header, 4);
  if (bytes) plain.set(bytes, 4 + header.length);
  const kind = bytes ? 1 : 0;
  const sealed = await keys.seal(pathOf(await keys.space(), kind), plain);
  const out = new Uint8Array(1 + sealed.length);
  out[0] = kind;
  out.set(sealed, 1);
  return out;
}

/** Null for anything that wasn't made with our key: a stranger in the room, or damage. */
async function open(keys: Keys, data: Uint8Array): Promise<Arrived | null> {
  const space = await keys.space();
  try {
    const plain = new Uint8Array(await keys.open(pathOf(space, data[0] ?? 0), data.subarray(1)));
    const length = new DataView(plain.buffer).getUint32(0);
    const header = new TextDecoder().decode(plain.subarray(4, 4 + length));
    return { message: JSON.parse(header) as Message, bytes: plain.slice(4 + length) };
  } catch {
    return null;
  }
}

export type LiveOptions = {
  socket(url: string): Socket;
  setTimer: SetTimer;
  /** There is something to do: a message arrived, or the room changed. */
  onMessage(): void;
  onRoom(): void;
};

export type Live = {
  /** `room` is 32 hex letters. */
  connect(address: string, room: string): void;
  disconnect(): void;
  peers(): number;
  state(): RelayState | null;
  /** Whether a device in the room will send this one everything. */
  hasSender(): boolean;
  /** Takes in what has arrived, and answers what was asked. */
  take(context: Connected): Promise<{ isUrgent: boolean; hasFiles: boolean }>;
  /** Asks for the next piece of a fill. */
  ask(context: Connected, state: State): Promise<void>;
  /** Sends what this device's folder says, if the others haven't heard it. */
  tell(context: Connected, state: State, news: News): Promise<void>;
};

export function createLive({ socket, setTimer, onMessage, onRoom }: LiveOptions): Live {
  let relay: Relay | null = null;
  let url = "";
  let inbox: Uint8Array[] = [];
  /** Devices here that have allowed this one, so they will send what it asks for. */
  const senders = new Set<string>();
  let told = "";
  let needsHello = false;
  let askedAt: number | null = null;
  let changedAt: number | null = null;
  let isBadAddress = false;
  let file: { hash: string; size: number; parts: Uint8Array<ArrayBuffer>[] } | null = null;

  const forget = () => {
    senders.clear();
    told = "";
    askedAt = null;
  };

  const disconnect = () => {
    relay?.close();
    relay = null;
    url = "";
    inbox = [];
    needsHello = false;
    isBadAddress = false;
    file = null;
    forget();
  };

  const send = async ({ keys }: Connected, message: Message, bytes?: Uint8Array) => {
    relay?.send(await seal(keys, message, bytes));
  };

  /** `vouched`: allowed by a person, not only there when this device joined. */
  async function isAllowed({ database }: Connected, id: string, vouched = true): Promise<boolean> {
    const [row] = await database.query(
      `SELECT 1 AS x FROM knapsync_devices WHERE id = ? AND isRemoved = 0
       AND ${vouched ? "isAllowed = 1" : "isAllowed > 0"}`,
      [id],
    );
    return row !== undefined;
  }

  /** Items that are being written, whose rows aren't to be read now. */
  async function unsettled(context: Connected): Promise<Set<string>> {
    const pending = await context.database.query("SELECT DISTINCT item FROM knapsync_pending");
    return new Set([...pending.map((row) => String(row.item)), ...(await busyItems(context))]);
  }

  async function sendItems(context: Connected, state: State, to: string, after: string | null) {
    const names = await itemNames(context);
    const { schema } = context;
    const order = (a: string, b: string) =>
      schema.rank(a) - schema.rank(b) || (a < b ? -1 : a > b ? 1 : 0);
    // Items added before `after` since it was sent are newer than `seq`, so they arrive anyway.
    let at = after === null ? 0 : names.findIndex((name) => order(name, after) > 0);
    if (at < 0) at = names.length;
    const entries: Entry[] = [];
    let size = 0;
    const busy = await unsettled(context);
    const from = at;
    while (at < names.length && size < PIECE) {
      const name = names[at] as string;
      // Sent half written it could stay so there, so the piece ends before it.
      if (busy.has(name)) break;
      const found = await baseEntries(context, "{}", [name]);
      entries.push(...found);
      size += JSON.stringify(found).length;
      at += 1;
    }
    // Nothing to send yet; it will ask again.
    if (at === from && at < names.length) return;
    const devices = await context.database.query(
      `SELECT id, readChange FROM knapsync_devices WHERE readChange > 0 AND id <> ?
       AND id NOT IN (SELECT deviceId FROM knapsync_held)`,
      [to],
    );
    await send(context, {
      type: "items",
      from: state.deviceId,
      to,
      after,
      next: at < names.length ? (names[at - 1] as string) : null,
      entries,
      done: at,
      total: names.length,
      seq: state.folder.seq,
      lastChange: state.lastChange,
      seen: Object.fromEntries(devices.map((d) => [String(d.id), Number(d.readChange)])),
    });
  }

  async function sendFile(
    context: Connected,
    state: State,
    { from, hash, part }: { from: string; hash: string; part: number },
  ) {
    const blob = await context.files.get(hash);
    const bytes = blob?.slice(part * FILE_PART, (part + 1) * FILE_PART);
    await send(
      context,
      { type: "file", from: state.deviceId, to: from, hash, part, isMissing: !bytes },
      new Uint8Array((await bytes?.arrayBuffer()) ?? new ArrayBuffer(0)),
    );
  }

  async function takeItems(
    context: Connected,
    state: State,
    fill: Fill,
    message: Extract<Message, { type: "items" }>,
  ) {
    if (message.from !== fill.from || message.after !== fill.after) return;
    askedAt = null;
    // The numbers that hold once everything has come are those from the start.
    if (fill.after === null) {
      fill.upTo = message.seq;
      fill.lastChange = message.lastChange;
      fill.seen = message.seen;
    }
    fill.after = message.next;
    fill.done = message.done;
    fill.total = message.total;
    const statements: SqlStatement[] = message.entries.map((entry) =>
      heldStatement(message.from, entry),
    );
    if (message.next === null) {
      fill.hasItems = true;
      statements.push(
        {
          sql: `UPDATE knapsync_devices SET readSeq = ?, readChange = ?, seenJson = ?
                WHERE id = ?`,
          params: [fill.upTo, fill.lastChange, JSON.stringify(fill.seen), message.from],
        },
        ...coveredStatements(state, fill.seen),
      );
      // To hear what changed there meanwhile.
      needsHello = true;
    }
    await context.database.batch([...statements, saveState(state)]);
  }

  async function takeFile(
    context: Connected,
    state: State,
    fill: Fill,
    message: Extract<Message, { type: "file" }>,
    bytes: Uint8Array<ArrayBuffer>,
  ) {
    if (message.from !== fill.from || message.hash !== file?.hash) return false;
    if (message.part !== file.parts.length) return false;
    askedAt = null;
    if (!message.isMissing) file.parts.push(bytes);
    if (!message.isMissing && file.parts.length < partsOf(file.size)) return false;
    const stored = !message.isMissing && (await storeFile(context, file.hash, file.parts));
    if (stored) {
      await context.database.batch([
        { sql: "UPDATE knapsync_files SET isWanted = 0 WHERE hash = ?", params: [file.hash] },
      ]);
      fill.files += 1;
    } else {
      // Left for storage to bring later.
      fill.skipped.push(file.hash);
    }
    await context.database.batch([saveState(state)]);
    file = null;
    return stored;
  }

  return {
    connect(address, room) {
      let next: string;
      try {
        next = roomUrl(address, room);
      } catch {
        // Shown as a relay that can't be reached. Everything else carries on.
        disconnect();
        isBadAddress = true;
        return;
      }
      if (next === url) return;
      disconnect();
      url = next;
      relay = connectRelay({
        url,
        socket,
        setTimer,
        onMessage(data) {
          inbox.push(data);
          onMessage();
        },
        onRoom() {
          forget();
          changedAt = null;
          needsHello = true;
          onRoom();
        },
      });
    },
    disconnect,
    peers: () => relay?.peers() ?? 0,
    state: () => (isBadAddress ? "down" : (relay?.state() ?? null)),
    hasSender: () => senders.size > 0,
    async take(context) {
      let isUrgent = false;
      let hasFiles = false;
      while (inbox.length > 0) {
        const arrived = await open(context.keys, inbox.shift() as Uint8Array);
        const state = await readState(context.database);
        if (!arrived || !state) continue;
        const { message, bytes } = arrived;
        if (message.from === state.deviceId || ("to" in message && message.to !== state.deviceId)) {
          continue;
        }
        const { fill } = state.folder;
        if (message.type === "hello") told = "";
        if (message.type === "recent" && message.recent.device === message.from) {
          const taken = await takeRecent(context, state, message.recent, fill?.hasItems === false);
          isUrgent ||= taken.isUrgent;
          // One that is still being filled hasn't got everything to send.
          const canSend =
            !message.isFilling &&
            message.recent.allowed.includes(state.deviceId) &&
            (await isAllowed(context, message.from, false));
          if (canSend) senders.add(message.from);
          else senders.delete(message.from);
        }
        if (message.type === "want" && !fill && (await isAllowed(context, message.from))) {
          await sendItems(context, state, message.from, message.after);
        }
        if (message.type === "wantFile" && (await isAllowed(context, message.from))) {
          await sendFile(context, state, message);
        }
        if (message.type === "items" && fill) await takeItems(context, state, fill, message);
        if (message.type === "file" && fill) {
          hasFiles = (await takeFile(context, state, fill, message, bytes)) || hasFiles;
        }
      }
      return { isUrgent, hasFiles };
    },
    async ask(context, state) {
      const { fill } = state.folder;
      if (!fill || senders.size === 0) return;
      if (!senders.has(fill.from)) {
        // Starting over is costly, so the one that was sending is given a moment to return.
        changedAt ??= context.now();
        if (fill.from && context.now() - changedAt < SWITCH_AFTER) return;
        // Another device numbers things differently, so it starts over.
        Object.assign(fill, {
          from: [...senders].sort()[0],
          after: null,
          hasItems: false,
          done: 0,
        });
        file = null;
        askedAt = null;
        await context.database.batch([saveState(state)]);
      }
      if (askedAt !== null && context.now() - askedAt < ASK_AGAIN) return;
      const from = state.deviceId;
      if (!fill.hasItems) {
        askedAt = context.now();
        await send(context, { type: "want", from, to: fill.from, after: fill.after });
        return;
      }
      if (!file) {
        const [next] = await context.database.query(
          `SELECT hash, byteSize FROM knapsync_files WHERE isWanted = 1 AND byteSize >= 0
           AND hash NOT IN (SELECT value FROM json_each(?)) LIMIT 1`,
          [JSON.stringify(fill.skipped)],
        );
        // Everything has come.
        if (!next) {
          state.folder.fill = null;
          await context.database.batch([saveState(state)]);
          return;
        }
        file = { hash: String(next.hash), size: Number(next.byteSize), parts: [] };
      }
      askedAt = context.now();
      const { hash, parts } = file;
      await send(context, { type: "wantFile", from, to: fill.from, hash, part: parts.length });
    },
    async tell(context, state, news) {
      if (!relay || relay.peers() === 0) return;
      if (needsHello) {
        needsHello = false;
        told = "";
        await send(context, { type: "hello", from: state.deviceId });
      }
      const key = JSON.stringify([state.folder.seq, Boolean(state.folder.fill), news]);
      if (key === told) return;
      // The files a change uses have to be there before it is heard of.
      await uploadFiles(context);
      const recent = await currentRecent(context, state, news);
      const isFilling = Boolean(state.folder.fill);
      await send(context, { type: "recent", from: state.deviceId, recent, isFilling });
      told = key;
    },
  };
}
