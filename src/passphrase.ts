/**
 * A sync code kept in storage, locked with a passphrase. Someone with the storage can fetch the
 * file but needs the passphrase to open it, so only people who know it can join.
 */
const ROUNDS = 600_000;
const MAX_ROUNDS = 10_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

type Wrapped = { v: 1; rounds: number; salt: string; iv: string; data: string };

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

/** The file to keep in storage. `rounds` is for tests; the file says how many it used. */
export async function wrapCode(
  code: string,
  passphrase: string,
  rounds = ROUNDS,
): Promise<Uint8Array> {
  if (!passphrase.trim()) throw new PassphraseError("A passphrase can't be empty");
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES)) as Bytes;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES)) as Bytes;
  const key = await lockKey(passphrase, salt, rounds);
  const data = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8(code)),
  );
  const file: Wrapped = {
    v: 1,
    rounds,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(data),
  };
  return utf8(JSON.stringify(file));
}

/** The code inside a file from `wrapCode`. Throws a `PassphraseError` when it isn't opened. */
export async function unwrapCode(bytes: Uint8Array, passphrase: string): Promise<string> {
  let file: Wrapped;
  try {
    file = JSON.parse(new TextDecoder().decode(bytes)) as Wrapped;
    if (file.v !== 1 || !(file.rounds >= 1 && file.rounds <= MAX_ROUNDS)) throw new Error();
  } catch {
    throw new PassphraseError("The sync file in storage can't be read");
  }
  try {
    const key = await lockKey(passphrase, fromBase64(file.salt), file.rounds);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(file.iv) },
      key,
      fromBase64(file.data),
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new PassphraseError("That passphrase is not right");
  }
}
