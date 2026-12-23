/**
 * The relay. A room passes each binary message to the other connections in it and forgets it. It
 * stores nothing and can't read what passes: devices encrypt it first.
 */
import { DurableObject } from "cloudflare:workers";
import { CLOSE, MAX_DEVICES, MAX_MESSAGE, RELAY_VERSION, type RoomMessage } from "./messages";

const WINDOW = 10_000;
const MESSAGES_PER_WINDOW = 400;
const BYTES_PER_WINDOW = 96 * 1024 * 1024;
const OPEN = 1;

type Env = {
  ROOMS: DurableObjectNamespace<Room>;
  /** Optional totals for whoever runs the relay: a device connected, and how many are there now. */
  COUNTS?: AnalyticsEngineDataset;
};
type Used = { since: number; messages: number; bytes: number };

export class Room extends DurableObject<Env> {
  // Lost when the room sleeps, which only happens after quiet longer than the window.
  private readonly used = new WeakMap<WebSocket, Used>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  fetch(): Response {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    if (this.open().length >= MAX_DEVICES) {
      // Never part of the room, and closed at once.
      server.accept();
      server.close(CLOSE.full, "The room is full");
    } else {
      // Lets the room sleep while devices stay connected. `server.accept()` would not.
      this.ctx.acceptWebSocket(server);
      this.env.COUNTS?.writeDataPoint({ blobs: ["connected"], doubles: [1, this.open().length] });
      this.announce();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(from: WebSocket, data: string | ArrayBuffer): void {
    if (typeof data === "string") return;
    if (data.byteLength > MAX_MESSAGE) {
      from.close(CLOSE.tooLarge, "Message too large");
      return;
    }
    if (this.isTooFast(from, data.byteLength)) {
      from.close(CLOSE.tooFast, "Too fast");
      return;
    }
    for (const ws of this.open()) if (ws !== from) ws.send(data);
  }

  webSocketClose(ws: WebSocket, code: number): void {
    // 1005 and 1006 say how it ended and can't be sent back.
    ws.close(code === 1005 || code === 1006 ? 1000 : code);
    this.announce(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.announce(ws);
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === OPEN);
  }

  /** Tells each device how many others are here. */
  private announce(leaving?: WebSocket): void {
    const here = this.open().filter((ws) => ws !== leaving);
    const message: RoomMessage = { type: "room", version: RELAY_VERSION, peers: here.length - 1 };
    for (const ws of here) ws.send(JSON.stringify(message));
  }

  private isTooFast(ws: WebSocket, bytes: number): boolean {
    const now = Date.now();
    let used = this.used.get(ws);
    if (!used || now - used.since >= WINDOW) {
      used = { since: now, messages: 0, bytes: 0 };
      this.used.set(ws, used);
    }
    used.messages += 1;
    used.bytes += bytes;
    return used.messages > MESSAGES_PER_WINDOW || used.bytes > BYTES_PER_WINDOW;
  }
}

export default {
  fetch(request: Request, env: Env): Response | Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return new Response("A knapsync relay");
    const room = /^\/room\/([0-9a-f]{32})$/.exec(pathname)?.[1];
    if (!room) return new Response("Not found", { status: 404 });
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  },
};
