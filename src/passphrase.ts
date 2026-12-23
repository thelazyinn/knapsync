/**
 * A sync code kept in storage, so that another device can join. Locked with a passphrase, only
 * people who know it can. Without one, getting into the storage is enough, and whoever runs the
 * storage could read what is synced too.
 */
import { keysFromCode } from "./keys.js";

const ROUNDS = 600_000;
const MAX_ROUNDS = 10_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

/** `space` tells whose file it is without opening it. Files from before it was added lack it. */
type Locked = {
  v: 1;
  space?: string;
  rounds: number;
  salt: string;
  iv: string;
  data: string;
};
type Unlocked = { v: 2; space: string; code: string };

export class PassphraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassphraseError";
  }
}

type Bytes = Uint8Array<ArrayBuffer>;

const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string): Bytes =>
  Uint8Array.from(atob(text), (char) => char.charCodeAt(0)) as Bytes;

async function lockKey(passphrase: string, salt: Bytes, rounds: number): Promise<CryptoKey> {
  // Keyboards and phones type the same words in different forms, and spaces slip in at the ends.
  const typed = utf8(passphrase.normalize("NFKC").trim());
  const base = await crypto.subtle.importKey("raw", typed, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** The file to keep in storage, open without a passphrase. `rounds` is for tests. */
export async function wrapCode(
  code: string,
  passphrase: string | null,
  rounds = ROUNDS,
): Promise<Uint8Array> {
  const space = await (await keysFromCode(code)).space();
  if (passphrase === null) {
    return utf8(JSON.stringify({ v: 2, space, code } satisfies Unlocked));
  }
  if (!passphrase.trim()) throw new PassphraseError("A passphrase can't be empty");
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES)) as Bytes;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES)) as Bytes;
  const key = await lockKey(passphrase, salt, rounds);
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8(code)),
  );
  const file: Locked = {
    v: 1,
    space,
    rounds,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(data),
  };
  return utf8(JSON.stringify(file));
}

function readFile(bytes: Uint8Array): Locked | Unlocked {
  try {
    const file = JSON.parse(new TextDecoder().decode(bytes)) as Locked | Unlocked;
    if (file.v === 2 && typeof file.code === "string" && typeof file.space === "string") {
      return file;
    }
    if (file.v === 1 && file.rounds >= 1 && file.rounds <= MAX_ROUNDS) return file;
  } catch {
    // Said below, as for anything else that isn't such a file.
  }
  throw new PassphraseError("The sync file in storage can't be read");
}

/** What a file from `wrapCode` says without opening it. Throws when it can't be read. */
export function describeWrapped(bytes: Uint8Array): { isLocked: boolean; space?: string } {
  const { v, space } = readFile(bytes);
  return { isLocked: v === 1, ...(space !== undefined && { space }) };
}

/** The code inside a file from `wrapCode`. Throws a `PassphraseError` when it isn't opened. */
export async function unwrapCode(bytes: Uint8Array, passphrase: string | null): Promise<string> {
  const file = readFile(bytes);
  if (file.v === 2) return file.code;
  if (passphrase === null) throw new PassphraseError("This sync has a password");
  try {
    const key = await lockKey(passphrase, fromBase64(file.salt), file.rounds);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(file.iv) },
      key,
      fromBase64(file.data),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new PassphraseError("That password is not right");
  }
}
