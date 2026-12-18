/**
 * Pretend devices that sync through pretend storage, and a random run of them. Storage here keeps
 * lists of updates in memory; real files, encryption and the database are other parts.
 */
import assert from "node:assert/strict";
import {
  answer,
  type Change,
  type Choice,
  type Device,
  edit,
  type Head,
  type Item,
  isReady,
  newItem,
  pack,
  preview,
  question,
  receive,
  remove,
  settle,
  type Update,
  type Version,
} from "../src/index.js";

type Entry = Update & { item: string };
type Folder = { generation: number; lastChange: number; entries: Entry[] };
export type Storage = Map<string, Folder>;

export class TestDevice {
  readonly device: Device;
  private readonly items = new Map<string, Item>();
  private readonly read: Version = {};
  private readonly position = new Map<string, { generation: number; count: number }>();
  private held: Entry[] = [];

  constructor(
    id: string,
    private readonly storage: Storage,
  ) {
    this.device = { id, lastChange: 0 };
    storage.set(id, { generation: 0, lastChange: 0, entries: [] });
  }

  item(name: string): Item {
    const item = this.items.get(name) ?? newItem();
    this.items.set(name, item);
    return item;
  }

  edit(name: string, row: string, value: string | null): void {
    const item = this.item(name);
    if (!item.head.deleted) edit(this.device, item, row, value);
  }

  remove(name: string): void {
    const item = this.item(name);
    if (item.rows.size > 0) this.send(name, remove(this.device, item));
  }

  question(name: string) {
    return question(this.device, this.item(name));
  }

  answer(name: string, choice: Choice): void {
    this.send(
      name,
      answer(this.device, this.item(name), choice, (row, _ours, theirs) => ({
        key: `${row}~${theirs}`,
        value: theirs,
      })),
    );
  }

  /** The item's rows as the user would see them, here or as another version has them. */
  shown(name: string, head?: Head): Record<string, string> {
    const item = this.item(name);
    const { rows } = head ? preview(this.device, item, head) : item;
    return Object.fromEntries(
      [...rows]
        .flatMap(([row, { value }]) => (value === null ? [] : [[row, value] as const]))
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  }

  /** Reads the other devices' folders, then saves what is unsaved here. */
  sync(from: string[]): void {
    for (const id of from) this.readFrom(id);
    for (const [name, item] of this.items) {
      const update = pack(this.device, item);
      if (update) this.send(name, [update]);
    }
  }

  /**
   * Rewrites this device's folder so it holds only the rows whose newest change is its own.
   * Not while anything is open.
   */
  tidy(): void {
    const isBusy = [...this.items.values()].some((i) => i.waiting.length > 0 || i.unsaved.size > 0);
    if (isBusy || this.held.length > 0) return;
    const entries: Entry[] = [];
    for (const [name, item] of this.items) {
      const changes = new Map<number, Change>();
      for (const [key, row] of item.rows) {
        if (row.deviceId !== this.device.id) continue;
        const order = item.applied.findLast(
          (u) => u.deviceId === row.deviceId && u.number === row.number && u.key === key,
        )?.order;
        const change = changes.get(row.number) ?? {
          deviceId: row.deviceId,
          number: row.number,
          order: order ?? row.number,
          rows: [],
        };
        change.rows.push({ key, value: row.value });
        changes.set(row.number, change);
      }
      entries.push({
        item: name,
        head: structuredClone(item.head),
        changes: [...changes.values()],
      });
    }
    const generation = this.folder(this.device.id).generation + 1;
    this.storage.set(this.device.id, {
      generation,
      lastChange: this.device.lastChange,
      entries,
    });
  }

  private folder(id: string): Folder {
    const folder = this.storage.get(id);
    assert(folder, `no folder for ${id}`);
    return folder;
  }

  private send(item: string, updates: Update[]): void {
    const folder = this.folder(this.device.id);
    for (const update of updates) folder.entries.push({ item, ...update });
    folder.lastChange = this.device.lastChange;
  }

  private readFrom(id: string): void {
    if (id === this.device.id) return;
    const folder = this.folder(id);
    const at = this.position.get(id);
    const start = at?.generation === folder.generation ? at.count : 0;
    this.held.push(...structuredClone(folder.entries.slice(start)));
    this.position.set(id, { generation: folder.generation, count: folder.entries.length });
    this.read[id] = folder.lastChange;

    const isKnown = (entry: Entry) => isReady(entry.head, this.device.id, this.read);
    const ready = this.held.filter(isKnown);
    this.held = this.held.filter((entry) => !isKnown(entry));
    for (const entry of ready) receive(this.item(entry.item), entry);
    for (const name of new Set(ready.map((entry) => entry.item))) {
      this.send(name, settle(this.device, this.item(name)));
    }
  }
}

const ITEMS = ["i0", "i1"];

/**
 * Devices edit, delete, sync, tidy and answer at random, then answer everything. Throws when they
 * don't end up the same, or when a device lost its own change without being asked.
 */
export function randomRun(seed: number, deviceCount: number, tidies: boolean, steps = 60) {
  let state = seed;
  const random = (below: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % below;
  };
  const pick = <T>(list: T[]) => list[random(list.length)] as T;

  const storage: Storage = new Map();
  const ids = ["a", "b", "c"].slice(0, deviceCount);
  const devices = ids.map((id) => new TestDevice(id, storage));
  let questions = 0;
  let keptBoth = 0;

  for (let step = 0; step < steps; step++) {
    const device = devices[random(deviceCount)] as TestDevice;
    const item = `i${random(2)}`;
    const what = random(20);
    if (what < 9) device.edit(item, `r${random(4)}`, `${device.device.id}${step}`);
    else if (what < 10) device.edit(item, `r${random(4)}`, null);
    else if (what < 11 && random(12) === 0) device.remove(item);
    else if (what < 16) device.sync(ids.filter(() => random(3) > 0));
    else if (what < 17 && tidies) device.tidy();
    else {
      const open = device.question(item);
      if (!open?.mustAnswer) continue;
      questions++;
      const roll = random(4);
      if (open.canAccept && roll < 2) device.answer(item, "accept");
      else {
        const choice = pick<Choice>(["mine", "theirs", "both"]);
        if (choice === "both") keptBoth++;
        device.answer(item, choice);
      }
    }
  }

  const syncAll = () => {
    for (const device of devices) device.sync(ids);
  };
  let quiet = 0;
  for (let round = 0; round < 60 && quiet < 3; round++) {
    syncAll();
    syncAll();
    quiet++;
    for (const device of devices) {
      for (const item of ITEMS) {
        const open = device.question(item);
        if (!open?.mustAnswer) continue;
        quiet = 0;
        // Everyone prefers the same side, so the devices can't swap choices forever.
        const theirs = JSON.stringify(Object.entries(device.shown(item, open.head)));
        const mine = JSON.stringify(Object.entries(device.shown(item)));
        const follow = open.canAccept ? "accept" : "theirs";
        device.answer(item, theirs <= mine ? follow : "mine");
        syncAll();
        syncAll();
      }
    }
  }

  const shown = (device: TestDevice) => ITEMS.map((item) => device.shown(item));
  const first = shown(devices[0] as TestDevice);
  for (const device of devices) {
    assert.deepEqual(shown(device), first, "devices differ");
    for (const item of ITEMS) {
      assert.equal(device.item(item).waiting.length, 0, "a question never ended");
    }
  }
  if (tidies) for (const device of devices) device.tidy();
  const late = new TestDevice("z", storage);
  late.sync(ids);
  late.sync(ids);
  assert.deepEqual(shown(late), first, "a new device differs");
  return { questions, keptBoth, items: first };
}
