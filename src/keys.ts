/**
 * The sync code and what is made from it. The code holds 160 random bits, and may end with
 * `@address` of the relay the devices use. Everything else is derived, so devices need only it.
 */
import { unzlibSync, zlibSync } from "fflate";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SECRET_BYTES = 20;
const CHECK_CHARS = 4;
const MAGIC = [0x4b, 0x4e, 0x53, 0x59]; // "KNSY"
export const FORMAT_VERSION = 1;
const HEADER = MAGIC.length + 1;
const IV_BYTES = 12;

/** True when a file says it was written in a format this version doesn't know. */
export const isNewerFormat = (bytes: Uint8Array) =>
  bytes.length > HEADER &&
  MAGIC.every((byte, i) => bytes[i] === byte) &&
  (bytes[MAGIC.length] ?? 0) > FORMAT_VERSION;

/**
 * Rounds a length up so that a file's size says little about which file it is, at a cost of at
 * most an eighth (the "Padmé" rule).
 */
function padded(length: number): number {
  if (length < 256) return 256;
  const exponent = 31 - Math.clz32(length);
  const step = 1 << (exponent - (32 - Math.clz32(exponent)));
  return Math.ceil(length / step) * step;
}

export type Keys = {
  /** Encrypts a file. Its path is checked too, so one file can't stand in for another. */
  seal(path: string, bytes: Uint8Array): Promise<Uint8Array>;
  open(path: string, bytes: Uint8Array): Promise<Uint8Array>;
  /** A file's name in storage, which doesn't give away which file it is. */
  fileName(fingerprint: string): Promise<string>;
  /** The folder in storage that belongs to this code. */
  space(): Promise<string>;
  roomId(): Promise<string>;
  /** The relay's address that the code ends with, or "". */
  relay(): Promise<string>;
};

export class CodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodeError";
  }
}

/** A file from a newer knapsync. */
export class NewerFormatError extends Error {
  constructor() {
    super("The file was written by a newer version");
    this.name = "NewerFormatError";
  }
}

type Bytes = Uint8Array<ArrayBuffer>;

const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;
const own = (bytes: Uint8Array): Bytes => new Uint8Array(bytes);
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

function encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >> bits) & 31];
    }
  }
  return bits > 0 ? out + ALPHABET[(value << (5 - bits)) & 31] : out;
}

function decode(text: string): Uint8Array {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text) {
    const at = ALPHABET.indexOf(char);
    if (at < 0) throw new CodeError(`A sync code has no "${char}"`);
    value = ((value << 5) | at) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

async function checkChars(secret: Uint8Array, relay: string): Promise<string> {
  const text = new Uint8Array([...secret, ...utf8(relay)]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", text));
  return encode(hash).slice(0, CHECK_CHARS);
}

async function format(secret: Uint8Array, relay: string): Promise<string> {
  const text = encode(secret) + (await checkChars(secret, relay));
  const groups = (text.match(/.{1,4}/g) ?? []).join("-");
  return relay ? `${groups}@${relay}` : groups;
}

export async function newCode(relay = ""): Promise<string> {
  return format(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)), relay);
}

export type ParsedCode = { secret: Uint8Array; relay: string; code: string };

/** Reads a code as typed: spaces, dashes, lower case and look-alike letters are forgiven. */
export async function parseCode(input: string): Promise<ParsedCode> {
  const at = input.indexOf("@");
  const relay = at < 0 ? "" : input.slice(at + 1).trim();
  const typed = (at < 0 ? input : input.slice(0, at))
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  const length = Math.ceil((SECRET_BYTES * 8) / 5);
  if (typed.length !== length + CHECK_CHARS) {
    throw new CodeError(`A sync code has ${length + CHECK_CHARS} letters and digits`);
  }
  const secret = decode(typed.slice(0, length));
  if ((await checkChars(secret, relay)) !== typed.slice(length)) {
    throw new CodeError("That sync code has a typing mistake");
  }
  return { secret, relay, code: await format(secret, relay) };
}

export async function keysFromCode(code: string): Promise<Keys> {
  const { secret, relay } = await parseCode(code);
  const root = await crypto.subtle.importKey("raw", own(secret), "HKDF", false, ["deriveBits"]);
  const derive = async (info: string, bytes: number) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(info) },
        root,
        bytes * 8,
      ),
    ) as Bytes;
  const encryption = await crypto.subtle.importKey(
    "raw",
    await derive("knapsync encryption", 32),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  const names = await crypto.subtle.importKey(
    "raw",
    await derive("knapsync file names", 32),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const space = hex(await derive("knapsync space", 8));
  const room = hex(await derive("knapsync room", 16));
  const checked = (header: Uint8Array, path: string) =>
    new Uint8Array([...header, ...utf8(path)]) as Bytes;

  return {
    async seal(path, bytes) {
      const header = new Uint8Array([...MAGIC, FORMAT_VERSION]);
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      // Files are mostly compressed already.
      const small = zlibSync(bytes, { level: path.includes("/files/") ? 0 : 6 });
      const packed = new Uint8Array(padded(4 + small.length));
      new DataView(packed.buffer).setUint32(0, small.length);
      packed.set(small, 4);
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: checked(header, path) },
          encryption,
          packed,
        ),
      );
      const out = new Uint8Array(HEADER + IV_BYTES + sealed.length);
      out.set(header);
      out.set(iv, HEADER);
      out.set(sealed, HEADER + IV_BYTES);
      return out;
    },
    async open(path, bytes) {
      if (bytes.length < HEADER + IV_BYTES || MAGIC.some((byte, i) => bytes[i] !== byte)) {
        throw new Error("Not a sync file");
      }
      if (isNewerFormat(bytes)) throw new NewerFormatError();
      const packed = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: own(bytes.subarray(HEADER, HEADER + IV_BYTES)),
          additionalData: checked(bytes.subarray(0, HEADER), path),
        },
        encryption,
        own(bytes.subarray(HEADER + IV_BYTES)),
      );
      const length = new DataView(packed).getUint32(0);
      return unzlibSync(new Uint8Array(packed, 4, length));
    },
    async fileName(fingerprint) {
      const sign = await crypto.subtle.sign("HMAC", names, utf8(fingerprint));
      return hex(new Uint8Array(sign).subarray(0, 24));
    },
    space: async () => space,
    roomId: async () => room,
    relay: async () => relay,
  };
}
