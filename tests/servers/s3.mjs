/** A pretend S3 bucket that really checks Signature Version 4. */
import { createHash, createHmac } from "node:crypto";
import { serve } from "./serve.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
const encode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const escapeXml = (value) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const refuse = (status, code, message = code) => ({
  status,
  headers: { "content-type": "application/xml" },
  body: `<Error><Code>${code}</Code><Message>${message}</Message></Error>`,
});

function check(request, url, body, keys) {
  const found =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=(\w+)$/.exec(
      request.headers.authorization ?? "",
    );
  if (!found) return refuse(403, "AccessDenied", "Access Denied");
  const [, id, scope, names, signature] = found;
  if (id !== keys.accessKeyId) return refuse(403, "InvalidAccessKeyId");
  if (request.headers["x-amz-content-sha256"] !== sha256(body)) {
    return refuse(400, "XAmzContentSHA256Mismatch");
  }
  const query = [...url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join("&");
  const canonical = [
    request.method,
    url.pathname,
    query,
    names
      .split(";")
      .map((name) => `${name}:${String(request.headers[name]).trim().replace(/\s+/g, " ")}\n`)
      .join(""),
    names,
    request.headers["x-amz-content-sha256"],
  ].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", request.headers["x-amz-date"], scope, sha256(canonical)].join(
    "\n",
  );
  const key = scope.split("/").reduce(hmac, `AWS4${keys.secretAccessKey}`);
  return hmac(key, toSign).toString("hex") === signature
    ? null
    : refuse(403, "SignatureDoesNotMatch");
}

export function s3Server(options = {}) {
  const {
    bucket = "test-bucket",
    accessKeyId = "test-access-key",
    secretAccessKey = "test-secret-key",
    pageSize = 1000,
  } = options;
  return serve((request, body, store) => {
    const url = new URL(request.url, "http://server");
    const cut = request.method === "PUT" && body.length < Number(request.headers["content-length"]);
    // A write that was cut off can't be checked, and is kept as far as it got.
    if (!cut) {
      const wrong = check(request, url, body, { accessKeyId, secretAccessKey });
      if (wrong) return wrong;
    }
    const [, first, ...rest] = url.pathname.split("/");
    if (first !== bucket) return refuse(404, "NoSuchBucket");
    const path = rest.map(decodeURIComponent).join("/");
    if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const after = url.searchParams.get("continuation-token") ?? "";
      const all = [...store.files.keys()]
        .filter((key) => key.startsWith(prefix) && key > after && store.isListed())
        .sort();
      const page = all.slice(0, pageSize);
      const items = page
        .map((key) => {
          const file = store.files.get(key);
          return `<Contents><Key>${escapeXml(key)}</Key><ETag>${escapeXml(file.etag)}</ETag><Size>${file.bytes.length}</Size></Contents>`;
        })
        .join("");
      const more =
        all.length > page.length
          ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${escapeXml(page.at(-1))}</NextContinuationToken>`
          : "<IsTruncated>false</IsTruncated>";
      return {
        status: 200,
        headers: { "content-type": "application/xml" },
        body: `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${more}${items}</ListBucketResult>`,
      };
    }
    if (request.method === "PUT") {
      store.put(path, body);
      return { status: 200, headers: { etag: store.files.get(path).etag } };
    }
    if (request.method === "DELETE") {
      store.remove(path);
      return { status: 204 };
    }
    if (request.method === "GET") {
      const file = store.get(path);
      if (!file) return refuse(404, "NoSuchKey");
      if (request.headers["if-none-match"] === file.etag) return { status: 304 };
      return { status: 200, headers: { etag: file.etag }, body: file.bytes };
    }
    return refuse(405, "MethodNotAllowed");
  }, options);
}
