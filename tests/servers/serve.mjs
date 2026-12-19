/**
 * The shared part of the two pretend storage servers: files in memory, and the ways a real
 * service misbehaves. Each is set as a rate from 0 to 1.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";

export async function serve(handle, { port = 0, random = Math.random, cors = true } = {}) {
  const happens = (rate = 0) => rate > 0 && random() < rate;
  const store = {
    /** Every file as it is now, by path. */
    files: new Map(),
    /** `refused` answers 503, `old` answers as before the last write, `cut` stops a write half
     * way, `silent` never answers. */
    faults: {},
    requests: [],
    previous: new Map(),
    get: (path) => (happens(store.faults.old) ? store.previous.get(path) : store.files.get(path)),
    isListed: () => !happens(store.faults.old),
    put(path, bytes) {
      const before = store.files.get(path);
      if (before) store.previous.set(path, before);
      store.files.set(path, { bytes, etag: `"${createHash("md5").update(bytes).digest("hex")}"` });
    },
    remove(path) {
      store.previous.delete(path);
      return store.files.delete(path);
    },
  };
  const server = createServer((request, response) => {
    if (cors) {
      response.setHeader("access-control-allow-origin", "*");
      // Named as asked for: "*" alone doesn't cover Authorization.
      const asked = request.headers["access-control-request-headers"];
      response.setHeader("access-control-allow-headers", asked ?? "*");
      response.setHeader(
        "access-control-allow-methods",
        "GET, POST, PUT, PATCH, DELETE, PROPFIND, MKCOL",
      );
      response.setHeader("access-control-expose-headers", "ETag");
    }
    const parts = [];
    request.on("data", (part) => parts.push(part));
    request.on("end", () => {
      const body = Buffer.concat(parts);
      store.requests.push({ method: request.method, url: request.url, body });
      if (cors && request.method === "OPTIONS") return response.writeHead(204).end();
      if (happens(store.faults.silent)) return undefined;
      if (happens(store.faults.refused)) return response.writeHead(503).end();
      const isCut =
        (request.method === "PUT" || request.method === "POST" || request.method === "PATCH") &&
        happens(store.faults.cut);
      const reply = handle(request, isCut ? body.subarray(0, body.length >> 1) : body, store);
      if (isCut) return response.destroy();
      response.writeHead(reply.status, reply.headers).end(reply.body);
      return undefined;
    });
  });
  await new Promise((done) => server.listen(port, "127.0.0.1", done));
  return Object.assign(store, {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
  });
}
