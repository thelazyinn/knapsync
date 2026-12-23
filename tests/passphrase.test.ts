import { describe, expect, it } from "vitest";
import {
  describeWrapped,
  keysFromCode,
  newCode,
  PassphraseError,
  unwrapCode,
  wrapCode,
} from "../src/index.js";

const ROUNDS = 1000;

describe("a code locked with a passphrase", () => {
  it("opens with the passphrase, however it was typed", async () => {
    const code = await newCode("relay.example");
    const file = await wrapCode(code, "Café lantern  pier", ROUNDS);
    expect(await unwrapCode(file, "  Café lantern  pier ")).toBe(code);
    expect(await unwrapCode(file, "Café lantern  pier")).toBe(code);
  });

  it("stays shut with another passphrase or a damaged file", async () => {
    const file = await wrapCode(await newCode(), "right passphrase", ROUNDS);
    await expect(unwrapCode(file, "wrong passphrase")).rejects.toThrow(PassphraseError);
    const damaged = new Uint8Array(file);
    damaged[damaged.length - 5] = (damaged[damaged.length - 5] ?? 0) ^ 1;
    await expect(unwrapCode(damaged, "right passphrase")).rejects.toThrow(PassphraseError);
    await expect(unwrapCode(new Uint8Array([1, 2, 3]), "right passphrase")).rejects.toThrow(
      PassphraseError,
    );
  });

  it("shows nothing of the code, and differs each time", async () => {
    const code = await newCode();
    const one = new TextDecoder().decode(await wrapCode(code, "a passphrase", ROUNDS));
    const two = new TextDecoder().decode(await wrapCode(code, "a passphrase", ROUNDS));
    expect(one).not.toBe(two);
    expect(one).not.toContain(code.slice(0, 8));
  });

  it("says whose it is and whether it is locked, without being opened", async () => {
    const code = await newCode();
    const space = await (await keysFromCode(code)).space();
    const locked = await wrapCode(code, "a passphrase", ROUNDS);
    expect(describeWrapped(locked)).toEqual({ isLocked: true, space });
    expect(describeWrapped(await wrapCode(code, null))).toEqual({ isLocked: false, space });
    await expect(unwrapCode(locked, null)).rejects.toThrow("has a password");
  });

  it("opens without a passphrase when it was made without one", async () => {
    const code = await newCode("relay.example");
    expect(await unwrapCode(await wrapCode(code, null), null)).toBe(code);
  });

  it("refuses an empty passphrase and a file asking for absurd work", async () => {
    await expect(wrapCode(await newCode(), "   ", ROUNDS)).rejects.toThrow(PassphraseError);
    const file = JSON.parse(
      new TextDecoder().decode(await wrapCode(await newCode(), "pass phrase", ROUNDS)),
    );
    // Below what the browser allows, so only the cap stands in the way, and it must say so.
    file.rounds = 50_000_000;
    await expect(
      unwrapCode(new TextEncoder().encode(JSON.stringify(file)), "pass phrase"),
    ).rejects.toThrow("can't be read");
  });
});
