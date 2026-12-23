/**
 * What devices say to each other through a relay: what their folder holds, as soon as it was saved.
 * It is encrypted like a file in storage, and storage has it already: a message that is lost costs
 * nothing but time.
 */
import type { Connected, State } from "../context.js";
import { currentRecent, type News } from "../folder.js";
import type { Recent } from "../format.js";
import type { Keys } from "../keys.js";
import { takeRecent } from "../read.js";
import {
  connectRelay,
  type Relay,
  type RelayState,
  roomUrl,
  type SetTimer,
  type Socket,
} from "./client.js";

type Body =
  /** Someone new is here: say what you have. */
  | { type: "hello" }
  /**
   * `tag` is the version storage gave it, so that a reader doesn't fetch the same file again.
   * `isFilling` tells versions before 0.4 not to ask this device to send everything it has.
   */
  | { type: "recent"; recent: Recent; tag?: string; isFilling: true }
  /** Files that others may be waiting for have been stored. */
  | { type: "stored" };

type Message = Body & { from: string };

const utf8 = new TextEncoder();
const pathOf = (space: string) => `${space}/relay`;

async function seal(keys: Keys, message: Message): Promise<Uint8Array> {
  const header = utf8.encode(JSON.stringify(message));
  const plain = new Uint8Array(4 + header.length);
  new DataView(plain.buffer).setUint32(0, header.length);
  plain.set(header, 4);
  const sealed = await keys.seal(pathOf(await keys.space()), plain);
  // The first byte was once the kind of message. 0 is the only one left.
  const out = new Uint8Array(1 + sealed.length);
  out.set(sealed, 1);
  return out;
}

/** Null for anything that wasn't made with our key: a stranger in the room, or damage. */
async function open(keys: Keys, data: Uint8Array): Promise<Message | null> {
  if (data[0] !== 0) return null;
  const path = pathOf(await keys.space());
  try {
    const plain = new Uint8Array(await keys.open(path, data.subarray(1)));
    const length = new DataView(plain.buffer).getUint32(0);
    return JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + length))) as Message;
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

export type Heard = {
  /** Folders that are fully read now, with the version storage has of them. */
  read: { device: string; tag: string }[];
  /** Another device stored files. */
  hasFiles: boolean;
};

export type Live = {
  /** `room` is 32 hex letters. */
  connect(address: string, room: string): void;
  disconnect(): void;
  /** The internet is back: a lost connection is made again now. */
  wake(): void;
  peers(): number;
  state(): RelayState | null;
  /** Takes in what has arrived. `state` is saved with it. */
  take(context: Connected, state: State): Promise<Heard>;
  /** Sends what this device's folder says, if the others haven't heard it. */
  tell(context: Connected, state: State, news: News): Promise<void>;
  /** Says that files were stored. */
  tellStored(context: Connected, state: State): Promise<void>;
};

export function createLive({ socket, setTimer, onMessage, onRoom }: LiveOptions): Live {
  let relay: Relay | null = null;
  let url = "";
  let inbox: Uint8Array[] = [];
  let told = "";
  let needsHello = false;
  let isBadAddress = false;

  const disconnect = () => {
    relay?.close();
    relay = null;
    url = "";
    inbox = [];
    needsHello = false;
    isBadAddress = false;
    told = "";
  };

  const send = async ({ keys }: Connected, message: Message) => {
    relay?.send(await seal(keys, message));
  };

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
          told = "";
          needsHello = true;
          onRoom();
        },
      });
    },
    disconnect,
    wake: () => relay?.wake(),
    peers: () => relay?.peers() ?? 0,
    state: () => (isBadAddress ? "down" : (relay?.state() ?? null)),
    async take(context, state) {
      const heard: Heard = { read: [], hasFiles: false };
      while (inbox.length > 0) {
        const message = await open(context.keys, inbox.shift() as Uint8Array);
        if (!message || message.from === state.deviceId) continue;
        if (message.type === "hello") told = "";
        if (message.type === "stored") heard.hasFiles = true;
        if (message.type === "recent" && message.recent.device === message.from) {
          const isComplete = await takeRecent(context, state, message.recent);
          if (isComplete && message.tag)
            heard.read.push({ device: message.from, tag: message.tag });
        }
      }
      return heard;
    },
    async tell(context, state, news) {
      if (!relay || relay.peers() === 0) return;
      const from = state.deviceId;
      if (needsHello) {
        needsHello = false;
        told = "";
        await send(context, { type: "hello", from });
      }
      const { seen: _, openedAt: __, ...worthTelling } = news;
      const { ownTag: tag } = state.folder;
      // A new version of the file is told of even when it says little: the others would fetch it.
      const key = JSON.stringify([state.folder.seq, tag, worthTelling]);
      if (key === told) return;
      const recent = await currentRecent(context, state, news);
      await send(context, { type: "recent", from, recent, ...(tag && { tag }), isFilling: true });
      told = key;
    },
    async tellStored(context, state) {
      if (relay && relay.peers() > 0) await send(context, { type: "stored", from: state.deviceId });
    },
  };
}
