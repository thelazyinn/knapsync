/**
 * The conflict rules. An item is the smallest thing two devices can disagree about, such as one
 * note or one setting. Everything here works on an item held in memory: the caller loads it, calls
 * these functions, stores the result in one transaction and sends the returned updates.
 */

/** For each device, the number of its newest change that is included. */
export type Version = Record<string, number>;

export type ChangeRef = { deviceId: string; number: number };

/** One version of an item, as devices tell each other about it. */
export type Head = {
  version: Version;
  /** Changes the version leaves out, because the user chose the other side. */
  dropped: string[];
  deleted: boolean;
  /** For each device that has to be asked: the change that asked. */
  asks: Record<string, ChangeRef>;
};

/** A row and the change that wrote it last. A null value means the row was removed. */
export type Row = ChangeRef & { value: string | null };

/** Rows of one item that one device saved together. */
export type Change = ChangeRef & {
  /** Changes are applied lowest first. */
  order: number;
  /** When it was made, on that device's clock. For showing only: no rule depends on it. */
  at?: number;
  rows: { key: string; value: string | null }[];
};

/** What one device tells the others about one item. */
export type Update = { head: Head; changes: Change[] };

export type Item = {
  /** This device's version. */
  head: Head;
  rows: Map<string, Row>;
  /** Rows edited since the last change, with what they held before. */
  unsaved: Map<string, Row | undefined>;
  /** What every applied change replaced, oldest first, so it can be taken back. */
  applied: (ChangeRef & {
    order: number;
    at?: number;
    key: string;
    before: Row | undefined;
    /** The old value was cleared away, so taking the change back leaves the newer one. */
    forgotten?: true;
  })[];
  /** Changes this device knows but doesn't have in its rows. */
  aside: Map<string, Change>;
  /** Other devices' versions that this one hasn't followed. */
  waiting: Head[];
  /** Rows of taken back changes whose old value was cleared away. See `repair`. */
  unrestored: Set<string>;
};

/** This device. `lastChange` counts up across all items and is never reused. */
export type Device = { id: string; lastChange: number };

export type Question = {
  head: Head;
  /** False when this device has nothing at stake: it waits for another to answer. */
  mustAnswer: boolean;
  /** True when the other side already includes everything here, so "accept" is possible. */
  canAccept: boolean;
};

/**
 * "mine" and "theirs" keep one side. "both" keeps both. "accept" agrees to a choice already made
 * on another device.
 */
export type Choice = "mine" | "theirs" | "both" | "accept";

/** Turns the other side's value of a row that both changed into a second row, or null. */
export type KeepBoth = (
  key: string,
  ours: string,
  theirs: string,
) => { key: string; value: string } | null;

/** Written when an answer repeats no row, so that the answer still counts as a change. */
const ANSWER_ONLY = "";

export function newItem(): Item {
  return {
    head: { version: {}, dropped: [], deleted: false, asks: {} },
    rows: new Map(),
    unsaved: new Map(),
    applied: [],
    aside: new Map(),
    waiting: [],
    unrestored: new Set(),
  };
}

/** Records a local edit. The next `pack` turns the edits into a change. */
export function edit(device: Device, item: Item, key: string, value: string | null): void {
  if (item.head.deleted) throw new Error("A deleted item can't be edited: ids are never reused.");
  if (!item.unsaved.has(key)) item.unsaved.set(key, item.rows.get(key));
  item.rows.set(key, { value, deviceId: device.id, number: 0 });
}

/** Saves the unsaved edits, and the current values of `repeat`, as one change. */
export function pack(device: Device, item: Item, repeat: Iterable<string> = []): Update | null {
  for (const key of repeat) {
    if (!item.unsaved.has(key)) item.unsaved.set(key, item.rows.get(key));
  }
  if (item.unsaved.size === 0) return null;
  const number = ++device.lastChange;
  item.head = { ...item.head, version: { ...item.head.version, [device.id]: number } };
  const order = Object.values(item.head.version).reduce((sum, n) => sum + n, 0);
  const change: Change = { deviceId: device.id, number, order, rows: [] };
  for (const [key, before] of item.unsaved) {
    const value = item.rows.get(key)?.value ?? null;
    item.rows.set(key, { value, deviceId: device.id, number });
    item.applied.push({ deviceId: device.id, number, order, key, before });
    change.rows.push({ key, value });
  }
  item.unsaved.clear();
  return { head: copyHead(item.head), changes: [change] };
}

/** Deleting wins over every other change, without a question. */
export function remove(device: Device, item: Item): Update[] {
  if (item.head.deleted) return [];
  const number = ++device.lastChange;
  erase(item, { ...item.head.version, [device.id]: number });
  const update = { head: copyHead(item.head), changes: [] };
  return [update, ...settle(device, item)];
}

/** Whether everything a version builds on has been read. Hold the update back until then. */
export function isReady(head: Head, deviceId: string, read: Version): boolean {
  return Object.entries(head.version).every(
    ([id, number]) => id === deviceId || number <= (read[id] ?? 0),
  );
}

/**
 * Takes in another device's update. Call `settle` after the last one. The rows of one change may
 * arrive in several updates, since a device sends only those it still holds.
 */
export function receive(item: Item, update: Update): void {
  for (const change of item.head.deleted ? [] : update.changes) {
    const id = changeId(change);
    const applied = item.applied.filter((undo) => changeId(undo) === id);
    const aside = item.aside.get(id);
    const known = new Set([...applied, ...(aside?.rows ?? [])].map((row) => row.key));
    const rows = change.rows.filter((row) => !known.has(row.key));
    if (aside) aside.rows.push(...rows);
    else if (applied.length > 0 || includes(item.head, change)) {
      for (const row of rows) applyLate(item, change, row);
    } else item.aside.set(id, copyChange(change));
  }
  item.waiting.push(copyHead(update.head));
}

/** Puts one row of an applied change where it belongs: below the changes made after it. */
function applyLate(item: Item, change: Change, { key, value }: Change["rows"][number]): void {
  const { deviceId, number, order, at } = change;
  const record = { deviceId, number, order, at, key };
  const above = item.applied.findIndex(
    (undo) =>
      undo.key === key &&
      (undo.order > order || (undo.order === order && undo.deviceId > deviceId)),
  );
  const later = item.applied[above];
  if (!later) {
    item.applied.push({ ...record, before: item.rows.get(key) });
    item.rows.set(key, { value, deviceId, number });
    return;
  }
  // What `later` replaced is now replaced by this change, cleared or not.
  const { forgotten, ...rest } = later;
  item.applied.splice(
    above,
    1,
    { ...record, before: later.before, ...(forgotten && { forgotten }) },
    { ...rest, before: { value, deviceId, number } },
  );
}

/** Follows the other devices as far as possible without the user. Returns what to send. */
export function settle(device: Device, item: Item): Update[] {
  const updates: Update[] = [];
  for (;;) {
    item.waiting = item.waiting.filter(
      (head, n) =>
        !buildsOn(item.head.version, head.version) &&
        !item.waiting.some(
          (other, m) =>
            m !== n &&
            buildsOn(other.version, head.version) &&
            (!buildsOn(head.version, other.version) || m < n),
        ),
    );
    const [head, ...others] = item.waiting;
    if (!head) return updates;

    if (item.head.deleted || item.waiting.some((other) => other.deleted)) {
      erase(
        item,
        item.waiting.reduce(
          (version, other) => mergeVersions(version, other.version),
          item.head.version,
        ),
      );
      item.waiting = [];
      return updates;
    }

    if (others.length > 0 || item.unsaved.size > 0) return updates;

    if (buildsOn(head.version, item.head.version) && !mustAsk(device, item, head)) {
      switchTo(device, item, head, false);
    } else if (contentOf(preview(device, item, head)) === contentOf(item)) {
      const update = agree(device, item, head);
      if (update) updates.push(update);
    } else {
      return updates;
    }
  }
}

/** The open question about an item. Call after `settle`. */
export function question(device: Device, item: Item): Question | null {
  const head = item.waiting[0];
  if (!head) return null;
  const isSaved = item.unsaved.size === 0;
  return {
    head,
    mustAnswer: !isSaved || mustAsk(device, item, head),
    canAccept: isSaved && buildsOn(head.version, item.head.version),
  };
}

/** Applies the user's answer to the open question. Returns what to send. */
export function answer(device: Device, item: Item, choice: Choice, keepBoth?: KeepBoth): Update[] {
  const theirs = item.waiting[0];
  if (!theirs) throw new Error("There is no question to answer.");
  if (choice === "both" && !keepBoth) throw new Error("This item can't keep both versions.");
  const saved = pack(device, item);
  const updates = saved ? [saved] : [];
  const mine = item.head;

  if (choice === "accept") {
    if (!buildsOn(theirs.version, mine.version)) {
      throw new Error("Accepting would lose a change made on this device.");
    }
    switchTo(device, item, theirs, true);
    return [...updates, ...settle(device, item)];
  }

  const known = knownChanges(item);
  const onlyIn = (side: Head, other: Head) =>
    known.filter((change) => includes(side, change) && !includes(other, change));
  const onlyMine = onlyIn(mine, theirs);
  const onlyTheirs = onlyIn(theirs, mine);
  const version = mergeVersions(mine.version, theirs.version);
  const asks = { ...mine.asks, ...theirs.asks };
  // Whoever wrote a change that is dropped or merged has to be asked too.
  const ask = (changes: ChangeRef[]) => {
    for (const { deviceId } of changes) {
      if (deviceId !== device.id) {
        asks[deviceId] = { deviceId: device.id, number: device.lastChange + 1 };
      }
    }
  };
  let repeat: Set<string>;

  if (choice === "both") {
    const mineKeys = keysOf(onlyMine);
    const clashes = [...keysOf(onlyTheirs)].filter((key) => mineKeys.has(key));
    const theirRows = preview(device, item, theirs).rows;
    const myRows = new Map(item.rows);
    const kept = new Set(
      known.filter((c) => includes(mine, c) || includes(theirs, c)).map(changeId),
    );
    const dropped = new Set(
      known.filter((c) => covers(version, c) && !kept.has(changeId(c))).map(changeId),
    );
    for (const id of [...mine.dropped, ...theirs.dropped]) {
      if (!kept.has(id)) dropped.add(id);
    }
    ask([...onlyMine, ...onlyTheirs]);
    switchTo(device, item, { version, dropped: [...dropped], deleted: false, asks }, true);
    for (const key of clashes) {
      const ourValue = myRows.get(key)?.value ?? null;
      const theirValue = theirRows.get(key)?.value ?? null;
      edit(device, item, key, ourValue ?? theirValue);
      if (ourValue !== null && theirValue !== null && ourValue !== theirValue) {
        const second = keepBoth?.(key, ourValue, theirValue);
        if (second) edit(device, item, second.key, second.value);
      }
    }
    repeat = new Set(clashes);
  } else {
    const [win, lose, lost] =
      choice === "mine" ? [mine, theirs, onlyTheirs] : [theirs, mine, onlyMine];
    const dropped = droppedBy(win, lose, lost);
    ask(lost);
    switchTo(device, item, { version, dropped, deleted: false, asks }, true);
    // Older copies of the dropped changes may be tidied away, so send the rows again.
    repeat = keysOf(lost);
  }

  const changed = pack(device, item, repeat.size > 0 ? repeat : [ANSWER_ONLY]);
  if (changed) updates.push(changed);
  return [...updates, ...settle(device, item)];
}

/**
 * Both sides hold the same content, so nobody is asked, and every device picks the same one of
 * the two histories.
 */
function agree(device: Device, item: Item, theirs: Head): Update | null {
  const mine = item.head;
  if (buildsOn(theirs.version, mine.version)) {
    switchTo(device, item, theirs, true);
    return null;
  }
  const [win, lose] = sortKey(mine) < sortKey(theirs) ? [mine, theirs] : [theirs, mine];
  const lost = knownChanges(item).filter((c) => includes(lose, c) && !includes(win, c));
  const merged: Head = {
    ...win,
    version: mergeVersions(win.version, lose.version),
    dropped: droppedBy(win, lose, lost),
  };
  switchTo(device, item, merged, true);
  return { head: copyHead(item.head), changes: [] };
}

/** The only function that applies changes or takes them back. */
function switchTo(device: Device, item: Item, target: Head, isAnswer: boolean): void {
  const losesOwn = item.applied.some(
    (undo) => undo.deviceId === device.id && !includes(target, undo),
  );
  if (losesOwn && !isAnswer) {
    throw new Error("A change made on this device would be taken back without asking.");
  }

  const again = new Map([...item.aside].filter(([, change]) => includes(target, change)));
  while (item.applied.some((undo) => !includes(target, undo))) {
    const undo = item.applied.pop() as Item["applied"][number];
    const id = changeId(undo);
    const into = includes(target, undo) ? again : item.aside;
    const change = into.get(id) ?? {
      deviceId: undo.deviceId,
      number: undo.number,
      order: undo.order,
      at: undo.at,
      rows: [],
    };
    into.set(id, change);
    change.rows.push({ key: undo.key, value: item.rows.get(undo.key)?.value ?? null });
    if (undo.forgotten) {
      item.unrestored.add(undo.key);
      continue;
    }
    if (undo.before) item.rows.set(undo.key, undo.before);
    else item.rows.delete(undo.key);
  }

  const ordered = [...again.values()].sort(
    (a, b) => a.order - b.order || (a.deviceId < b.deviceId ? -1 : 1),
  );
  for (const { deviceId, number, order, at, rows } of ordered) {
    item.aside.delete(changeId({ deviceId, number }));
    for (const { key, value } of rows) {
      item.applied.push({ deviceId, number, order, at, key, before: item.rows.get(key) });
      item.rows.set(key, { value, deviceId, number });
    }
  }
  item.head = copyHead(target);
}

/**
 * A row that kept a newer value, because the old one was gone, is saved as a new change, so every
 * device ends up with the value this one has.
 */
export function repair(device: Device, item: Item): Update | null {
  const keys = [...item.unrestored];
  item.unrestored.clear();
  return item.head.deleted || keys.length === 0 ? null : pack(device, item, keys);
}

/** The item as it would be after following `target`, for example to show the other side. */
export function preview(device: Device, item: Item, target: Head): Item {
  const copy: Item = {
    head: item.head,
    rows: new Map(item.rows),
    unsaved: new Map(),
    applied: [...item.applied],
    aside: new Map([...item.aside].map(([id, change]) => [id, copyChange(change)])),
    waiting: [],
    unrestored: new Set(),
  };
  switchTo(device, copy, target, true);
  return copy;
}

/** True when following `head` would take back, or merge into, this device's work without a yes. */
function mustAsk(device: Device, item: Item, head: Head): boolean {
  const asked = head.asks[device.id];
  if (asked && !covers(item.head.version, asked)) return true;
  return knownChanges(item).some(
    (c) => c.deviceId === device.id && includes(item.head, c) && !includes(head, c),
  );
}

function erase(item: Item, version: Version): void {
  item.head = { version, dropped: [], deleted: true, asks: item.head.asks };
  item.rows.clear();
  item.unsaved.clear();
  item.applied = [];
  item.aside.clear();
}

/** Every change whose values this device holds, with the rows it touched. */
function knownChanges(item: Item): (ChangeRef & { keys: string[] })[] {
  const known = new Map<string, ChangeRef & { keys: string[] }>();
  for (const { deviceId, number, key } of item.applied) {
    const id = changeId({ deviceId, number });
    const change = known.get(id) ?? { deviceId, number, keys: [] };
    change.keys.push(key);
    known.set(id, change);
  }
  for (const [id, { deviceId, number, rows }] of item.aside) {
    known.set(id, { deviceId, number, keys: rows.map((row) => row.key) });
  }
  return [...known.values()];
}

function keysOf(changes: { keys: string[] }[]): Set<string> {
  return new Set(changes.flatMap((change) => change.keys));
}

/** What `win` had dropped, plus `lost`, plus what `lose` had dropped and `win` doesn't have. */
function droppedBy(win: Head, lose: Head, lost: ChangeRef[]): string[] {
  const dropped = new Set([...win.dropped, ...lost.map(changeId)]);
  for (const id of lose.dropped) {
    const at = id.lastIndexOf(":");
    const change = { deviceId: id.slice(0, at), number: Number(id.slice(at + 1)) };
    if (!includes(win, change)) dropped.add(id);
  }
  return [...dropped];
}

function changeId({ deviceId, number }: ChangeRef): string {
  return `${deviceId}:${number}`;
}

function covers(version: Version, { deviceId, number }: ChangeRef): boolean {
  return number <= (version[deviceId] ?? 0);
}

function includes(head: Head, change: ChangeRef): boolean {
  return covers(head.version, change) && !head.dropped.includes(changeId(change));
}

/** True when `a` has seen everything `b` has. */
function buildsOn(a: Version, b: Version): boolean {
  return Object.entries(b).every(([deviceId, number]) => number <= (a[deviceId] ?? 0));
}

function mergeVersions(a: Version, b: Version): Version {
  const merged = { ...a };
  for (const [deviceId, number] of Object.entries(b)) {
    merged[deviceId] = Math.max(merged[deviceId] ?? 0, number);
  }
  return merged;
}

/** A fixed order for two versions, the same on every device. */
function sortKey(head: Head): string {
  return Object.keys(head.version)
    .sort()
    .map((deviceId) => changeId({ deviceId, number: head.version[deviceId] ?? 0 }))
    .join();
}

function contentOf(item: Item): string {
  return JSON.stringify(
    [...item.rows]
      .flatMap(([key, { value }]) => (value === null ? [] : [[key, value] as const]))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

function copyHead(head: Head): Head {
  return {
    version: { ...head.version },
    dropped: [...head.dropped],
    deleted: head.deleted,
    asks: { ...head.asks },
  };
}

function copyChange(change: Change): Change {
  return { ...change, rows: [...change.rows] };
}
