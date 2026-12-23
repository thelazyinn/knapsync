/**
 * A connection to a room, which comes back by itself after it drops. Messages of any size are cut
 * into pieces a room will pass on, and put together on the other side.
 */
import { CLOSE, RELAY_VERSION, type RoomMessage, roomPath } from "./messages.js";

export type RelayState = "connecting" | "open" | "old" | "down";

export type SetTimer = (ms: number, run: () => void) => () => void;

/** The part of a WebSocket that is used. */
export type Socket = {
  binaryType: string;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
};

export type Relay = {
  send(message: Uint8Array): void;
  /** Other devices in the room. */
  peers(): number;
  state(): RelayState;
  /** Tries again now, unless the room turned us away. */
  wake(): void;
  close(): void;
};

export type RelayOptions = {
  url: string;
  socket(url: string): Socket;
  setTimer: SetTimer;
  onMessage(message: Uint8Array): void;
  /** After joining, after losing the room, and whenever the number of others changes. */
  onRoom(): void;
};

export const PIECE = 1024 * 1024;
/** A message larger than this isn't put together. */
const LARGEST = 256 * PIECE;
/** Each piece starts with the message's number, its own number and how many there are. */
const HEADER = 8;
const PING_EVERY = 40_000;
const FIRST_RETRY = 1_000;
const LAST_RETRY = 5 * 60_000;

/** The address a sync code carries, as the address of one room. */
export function roomUrl(address: string, room: string): string {
  const url = new URL(/^[a-z]+:\/\//i.test(address) ? address : `wss://${address}`);
  if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol === "https:") url.protocol = "wss:";
  url.pathname = url.pathname.replace(/\/$/, "") + roomPath(room);
  return url.href;
}

export function cut(message: Uint8Array): Uint8Array<ArrayBuffer>[] {
  const id = crypto.getRandomValues(new Uint32Array(1))[0] as number;
  const count = Math.max(1, Math.ceil(message.length / PIECE));
  return Array.from({ length: count }, (_, i) => {
    const part = message.subarray(i * PIECE, (i + 1) * PIECE);
    const piece = new Uint8Array(HEADER + part.length);
    const header = new DataView(piece.buffer);
    header.setUint32(0, id);
    header.setUint16(4, i);
    header.setUint16(6, count);
    piece.set(part, HEADER);
    return piece;
  });
}

type Partial = { parts: (Uint8Array | undefined)[]; left: number };

/** Returns each whole message as its last piece arrives. */
export function joiner(): (piece: Uint8Array) => Uint8Array | null {
  const partial = new Map<number, Partial>();
  let held = 0;
  return (piece) => {
    if (piece.length < HEADER) return null;
    const header = new DataView(piece.buffer, piece.byteOffset);
    const [id, i, count] = [header.getUint32(0), header.getUint16(4), header.getUint16(6)];
    const part = piece.subarray(HEADER);
    if (count === 1) return part;
    if (i >= count || count * PIECE > LARGEST) return null;
    const found = partial.get(id) ?? { parts: new Array(count), left: count };
    if (found.parts.length !== count || found.parts[i]) return null;
    // Pieces that never complete are dropped rather than kept for ever.
    if (held > LARGEST) {
      partial.clear();
      held = 0;
    }
    partial.set(id, found);
    found.parts[i] = part;
    found.left -= 1;
    held += part.length;
    if (found.left > 0) return null;
    partial.delete(id);
    const parts = found.parts as Uint8Array[];
    const whole = new Uint8Array(parts.reduce((sum, one) => sum + one.length, 0));
    let at = 0;
    for (const one of parts) {
      whole.set(one, at);
      at += one.length;
    }
    held -= whole.length;
    return whole;
  };
}

export function connectRelay({ url, socket, setTimer, onMessage, onRoom }: RelayOptions): Relay {
  let current: Socket | null = null;
  let state: RelayState = "connecting";
  let peers = 0;
  let retry = 0;
  let isClosed = false;
  let isRefused = false;
  let cancel: (() => void) | null = null;

  const wait = (ms: number, run: () => void) => {
    cancel?.();
    cancel = setTimer(ms, run);
  };

  const lost = (next: RelayState, code?: number) => {
    const ws = current;
    if (!ws) return;
    current = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.close(1000);
    const had = state;
    state = next;
    peers = 0;
    if (isClosed) return;
    // A room that turned us away won't have changed its mind a second later.
    isRefused = next === "old" || code === CLOSE.full || code === CLOSE.tooFast;
    retry = isRefused ? LAST_RETRY : Math.min(retry ? retry * 2 : FIRST_RETRY, LAST_RETRY);
    wait(retry * (1 + Math.random()), open);
    if (had === "open" || next === "old") onRoom();
  };

  let isAnswered = true;
  const ping = (ws: Socket) => {
    wait(PING_EVERY, () => {
      if (!isAnswered) return lost("down");
      isAnswered = false;
      ws.send("ping");
      ping(ws);
    });
  };

  function open(): void {
    if (isClosed) return;
    let ws: Socket;
    try {
      ws = socket(url);
    } catch {
      state = "down";
      retry = LAST_RETRY;
      wait(retry, open);
      return;
    }
    current = ws;
    ws.binaryType = "arraybuffer";
    const join = joiner();
    ws.onclose = ({ code }) => lost("down", code);
    ws.onmessage = ({ data }) => {
      // Anything at all shows the connection is alive, also while a pong waits behind it.
      isAnswered = true;
      if (typeof data !== "string") {
        const message = join(new Uint8Array(data as ArrayBuffer));
        if (message) onMessage(message);
        return;
      }
      if (data === "pong") return;
      const room = JSON.parse(data) as RoomMessage;
      if (room.type !== "room") return;
      if (room.version < RELAY_VERSION) return lost("old");
      const isFirst = state !== "open";
      state = "open";
      retry = 0;
      peers = room.peers;
      if (isFirst) ping(ws);
      onRoom();
    };
  }

  open();

  return {
    send(message) {
      if (state !== "open" || !current) return;
      for (const piece of cut(message)) current.send(piece);
    },
    peers: () => peers,
    state: () => state,
    wake() {
      if (isClosed || current || isRefused) return;
      cancel?.();
      retry = 0;
      open();
    },
    close() {
      isClosed = true;
      cancel?.();
      lost("down");
    },
  };
}
