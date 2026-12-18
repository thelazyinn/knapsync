import { describe, expect, it } from "vitest";
import { CodeError, keysFromCode, NewerFormatError, newCode, parseCode } from "../src/index.js";

const text = (value: string) => new TextEncoder().encode(value);

/** Bytes that don't compress. One call gives at most 65536. */
function noise(length: number) {
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length; at += 65_536) {
    crypto.getRandomValues(bytes.subarray(at, at + 65_536));
  }
  return bytes;
}

describe("the sync code", () => {
  it("is read however it is typed", async () => {
    const code = await newCode("relay.example");
    const [typed, relay] = code.split("@") as [string, string];
    const sloppy = `  ${typed.toLowerCase().replaceAll("-", " ").replaceAll("1", "l").replaceAll("0", "o")}@${relay}`;
    expect((await parseCode(sloppy.trim())).code).toBe(code);
    expect((await parseCode(code)).relay).toBe("relay.example");
  });

  it("notices a typing mistake and a wrong length", async () => {
    const code = await newCode();
    const first = code[0] === "7" ? "8" : "7";
    await expect(parseCode(first + code.slice(1))).rejects.toThrow(CodeError);
    await expect(parseCode(code.slice(1))).rejects.toThrow(CodeError);
    await expect(parseCode(`${code}@other.example`)).rejects.toThrow(CodeError);
  });

  it("gives the same keys on every device and different ones for another code", async () => {
    const code = await newCode();
    const one = await keysFromCode(code);
    const two = await keysFromCode(code);
    const other = await keysFromCode(await newCode());
    const sealed = await one.seal("a/b", text("hello"));
    expect(await two.open("a/b", sealed)).toEqual(text("hello"));
    await expect(other.open("a/b", sealed)).rejects.toThrow();
    expect(await two.fileName("x")).toBe(await one.fileName("x"));
    expect(await other.fileName("x")).not.toBe(await one.fileName("x"));
    expect(await other.space()).not.toBe(await one.space());
    expect(await one.roomId()).not.toContain(await one.space());
  });
});

describe("an encrypted file", () => {
  it("can't stand in for another, be changed or be read", async () => {
    const keys = await keysFromCode(await newCode());
    const sealed = await keys.seal("a/one", text("the lighthouse keeper".repeat(20)));
    await expect(keys.open("a/two", sealed)).rejects.toThrow();
    const changed = sealed.slice();
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    await expect(keys.open("a/one", changed)).rejects.toThrow();
    expect(new TextDecoder().decode(sealed)).not.toContain("lighthouse");
    // Never the same bytes twice.
    expect(await keys.seal("a/one", text("x"))).not.toEqual(await keys.seal("a/one", text("x")));
  });

  it("hides how long it is, within an eighth", async () => {
    const keys = await keysFromCode(await newCode());
    const size = async (length: number) => (await keys.seal("s/files/x/0", noise(length))).length;
    expect(await size(100_000)).toBe(await size(100_200));
    expect(await size(100_000)).toBeLessThan(112_600);
    const long = noise(50_000);
    expect(await keys.open("a", await keys.seal("a", long))).toEqual(long);
  });

  it("says when a newer version wrote it", async () => {
    const keys = await keysFromCode(await newCode());
    const sealed = await keys.seal("a", text("x"));
    sealed[4] = 2;
    await expect(keys.open("a", sealed)).rejects.toThrow(NewerFormatError);
  });
});
