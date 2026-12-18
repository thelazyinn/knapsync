/** A relay in memory. Nothing moves until `deliver` is called. */
import type { Socket } from "../src/relay/client.js";

export type PretendRelay = {
  socket(url: string): Socket;
  /** Delivers one thing that is on its way. False when nothing is. */
  deliver(): boolean;
  /** Everything devices sent. */
  received: Uint8Array[];
  /** Turns away every connection and drops those it has. */
  isDown: boolean;
  setDown(isDown: boolean): void;
  /** Drops one connection, as a phone losing signal does. */
  drop(socket: Socket): void;
  /** Connections in rooms, oldest first. */
  sockets(): Socket[];
};

export function pretendRelay(): PretendRelay {
  const rooms = new Map<string, Set<Socket>>();
  const queue: (() => void)[] = [];
  const room = (url: string) => {
    const found = rooms.get(url) ?? new Set<Socket>();
    rooms.set(url, found);
    return found;
  };
  const tell = (socket: Socket, data: unknown) => queue.push(() => socket.onmessage?.({ data }));
  const announce = (url: string) => {
    const here = room(url);
    const message = JSON.stringify({ type: "room", version: 1, peers: here.size - 1 });
    for (const socket of here) tell(socket, message);
  };
  const leave = (url: string, socket: Socket) => {
    if (room(url).delete(socket)) announce(url);
  };
  const urls = new Map<Socket, string>();

  const relay: PretendRelay = {
    received: [],
    isDown: false,
    socket(url) {
      const socket: Socket = {
        binaryType: "arraybuffer",
        onmessage: null,
        onclose: null,
        send(data) {
          if (typeof data === "string" || !room(url).has(socket)) return;
          const bytes = data.slice();
          relay.received.push(bytes);
          for (const other of room(url)) {
            if (other !== socket) tell(other, bytes.slice().buffer);
          }
        },
        close: () => leave(url, socket),
      };
      urls.set(socket, url);
      queue.push(() => {
        if (relay.isDown) return socket.onclose?.({ code: 1006 });
        room(url).add(socket);
        announce(url);
      });
      return socket;
    },
    deliver() {
      const next = queue.shift();
      next?.();
      return next !== undefined;
    },
    setDown(isDown) {
      relay.isDown = isDown;
      if (isDown) for (const socket of relay.sockets()) relay.drop(socket);
    },
    drop(socket) {
      leave(urls.get(socket) as string, socket);
      socket.onclose?.({ code: 1006 });
    },
    sockets: () => [...rooms.values()].flatMap((here) => [...here]),
  };
  return relay;
}
