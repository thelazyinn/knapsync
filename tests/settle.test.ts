import { describe, expect, it } from "vitest";
import { isReady } from "../src/index.js";
import { randomRun, type Storage, TestDevice } from "./devices.js";

function devices(...ids: string[]) {
  const storage: Storage = new Map();
  return ids.map((id) => new TestDevice(id, storage));
}

/** Two devices that both hold the same item. */
function pair() {
  const [a, b] = devices("a", "b") as [TestDevice, TestDevice];
  a.edit("note", "title", "Plan");
  a.sync([]);
  b.sync(["a"]);
  return [a, b] as const;
}

/** The same, after each changed the title without seeing the other's. */
function conflict() {
  const [a, b] = pair();
  a.edit("note", "title", "From a");
  b.edit("note", "title", "From b");
  a.sync([]);
  b.sync(["a"]);
  a.sync(["b"]);
  return [a, b] as const;
}

describe("the conflict rules", () => {
  it("follows a newer version without asking", () => {
    const [a, b] = pair();
    a.edit("note", "title", "New plan");
    a.sync([]);
    b.sync(["a"]);
    expect(b.shown("note")).toEqual({ title: "New plan" });
    expect(b.question("note")).toBeNull();
  });

  it("asks both devices when both changed an item, and keeps each one's own", () => {
    const [a, b] = conflict();
    expect(a.question("note")?.mustAnswer).toBe(true);
    expect(b.question("note")?.mustAnswer).toBe(true);
    expect(a.shown("note")).toEqual({ title: "From a" });
    expect(b.shown("note")).toEqual({ title: "From b" });
  });

  it("replaces a change the other device chose against, without asking", () => {
    const [a, b] = conflict();
    a.answer("note", "mine");
    b.sync(["a"]);
    expect(b.shown("note")).toEqual({ title: "From a" });
    expect(b.question("note")).toBeNull();
  });

  it("still asks when this device made another change after the question", () => {
    const [a, b] = conflict();
    a.answer("note", "mine");
    b.edit("note", "body", "Typed since");
    b.sync(["a"]);
    expect(b.shown("note")).toEqual({ body: "Typed since", title: "From b" });
    expect(b.question("note")?.mustAnswer).toBe(true);
  });

  it("follows the choosing device's later changes too", () => {
    const [a, b] = conflict();
    a.answer("note", "mine");
    a.edit("note", "body", "More");
    a.sync([]);
    b.sync(["a"]);
    expect(b.shown("note")).toEqual({ body: "More", title: "From a" });
    expect(b.question("note")).toBeNull();
  });

  it("keeps both versions of a row", () => {
    const [a, b] = conflict();
    a.answer("note", "both");
    expect(a.shown("note")).toEqual({ title: "From a", "title~From b": "From b" });
    b.sync(["a"]);
    expect(b.shown("note")).toEqual(a.shown("note"));
  });

  it("tells the other device about keeping both, even when no row clashed", () => {
    const [a, b] = pair();
    a.edit("note", "body", "From a");
    b.edit("note", "footer", "From b");
    a.sync([]);
    b.sync(["a"]);
    a.sync(["b"]);
    a.answer("note", "both");
    b.sync(["a"]);
    expect(b.question("note")).toBeNull();
    expect(b.shown("note")).toEqual({ body: "From a", footer: "From b", title: "Plan" });
  });

  it("lets a delete win without a question", () => {
    const [a, b] = pair();
    b.edit("note", "title", "Still writing");
    a.remove("note");
    b.sync(["a"]);
    a.sync(["b"]);
    for (const device of [a, b]) {
      expect(device.shown("note")).toEqual({});
      expect(device.question("note")).toBeNull();
    }
  });

  it("asks nothing when both made the same change", () => {
    const [a, b] = pair();
    a.edit("note", "title", "Same");
    b.edit("note", "title", "Same");
    a.sync([]);
    b.sync(["a"]);
    a.sync(["b"]);
    b.sync(["a"]);
    expect(a.question("note")).toBeNull();
    expect(b.question("note")).toBeNull();
  });

  it("lets a device that changed nothing wait for the answer, then follow it", () => {
    const [a, b, c] = devices("a", "b", "c") as [TestDevice, TestDevice, TestDevice];
    a.edit("note", "title", "Plan");
    a.sync([]);
    b.sync(["a"]);
    c.sync(["a"]);
    a.edit("note", "title", "From a");
    b.edit("note", "title", "From b");
    a.sync([]);
    b.sync([]);
    c.sync(["a", "b"]);
    expect(c.question("note")?.mustAnswer ?? false).toBe(false);
    a.sync(["b"]);
    a.answer("note", "theirs");
    b.sync(["a"]);
    c.sync(["a", "b"]);
    expect(c.shown("note")).toEqual({ title: "From b" });
    expect(c.question("note")).toBeNull();
  });

  it("holds a version back until everything it builds on was read", () => {
    const head = { version: { a: 2, b: 1 }, dropped: [], deleted: false };
    expect(isReady(head, "b", { a: 1 })).toBe(false);
    expect(isReady(head, "b", { a: 2 })).toBe(true);
  });
});

describe("random devices", () => {
  it.each([
    { count: 2, tidies: false },
    { count: 2, tidies: true },
    { count: 3, tidies: false },
    { count: 3, tidies: true },
  ])("end up the same: $count devices, tidying $tidies", ({ count, tidies }) => {
    const failures: string[] = [];
    let questions = 0;
    let keptBoth = 0;
    for (let seed = 1; seed <= 500; seed++) {
      try {
        const run = randomRun(seed, count, tidies);
        questions += run.questions;
        keptBoth += run.keptBoth;
      } catch (error) {
        failures.push(`seed ${seed}: ${error instanceof Error ? error.message : error}`);
      }
    }
    expect(failures).toEqual([]);
    expect(questions).toBeGreaterThan(200);
    expect(keptBoth).toBeGreaterThan(50);
  });
});
