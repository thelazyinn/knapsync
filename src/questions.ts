/** What the user is asked, and what happens to their answer. */
import { positionStatements, stampNew } from "./apply.js";
import { type Connected, readState, saveState } from "./context.js";
import type { SqlStatement } from "./database.js";
import {
  deviceOf,
  type Loaded,
  loadItem,
  removedDevices,
  restored,
  saveItem,
  writers,
} from "./items.js";
import type { RowValue, SyncKind } from "./kinds.js";
import { append } from "./outbox.js";
import { entryOf, fileRefs, packPending } from "./pack.js";
import { unrecorded } from "./recording.js";
import {
  answer,
  type Choice,
  type Head,
  type KeepBoth,
  preview,
  question,
  repair,
} from "./settle.js";
import { rowKey, splitItem, splitKey } from "./tables.js";

export type Question = {
  item: string;
  /** Which two versions this is about. An answer to an older question is ignored. */
  revision: string;
  kind: string;
  id: string;
  /** False when this device has nothing at stake and another one is to answer. */
  canAnswer: boolean;
  /** The other side already includes everything here: the question is only "replace yours?". */
  canAccept: boolean;
  canKeepBoth: boolean;
  /** The names of the devices whose changes are on the other side. */
  devices: string[];
  /** When each side's differing rows were written, by the writer's clock. Only for showing. */
  mineAt?: number;
  theirsAt?: number;
  /** The rows that differ, as they are here and as the other side has them. */
  mine: RowValue[];
  theirs: RowValue[];
};

const rowOf = (key: string, value: string): RowValue => {
  const { table, keyJson } = splitKey(key);
  return { table, key: JSON.parse(keyJson), values: JSON.parse(value) };
};

function keepBothOf(kind: SyncKind): KeepBoth | undefined {
  const keep = kind.keepBoth;
  if (!keep) return undefined;
  return (key, ours, theirs) => {
    const second = keep(rowOf(key, ours), rowOf(key, theirs));
    return (
      second && {
        key: rowKey(second.table, JSON.stringify(second.key)),
        value: JSON.stringify(second.values),
      }
    );
  };
}

const revisionOf = (mine: Head, theirs: Head) => JSON.stringify([mine.version, theirs]);

async function questionAbout(context: Connected, name: string): Promise<Question | null> {
  const state = await readState(context.database);
  const kind = context.schema.kindOf(name);
  if (!state || !kind) return null;
  const loaded: Loaded = await loadItem(context, name);
  const device = deviceOf(state);
  const found = question(device, loaded.item);
  if (!found) return null;
  const theirs = preview(device, loaded.item, found.head).rows;
  const mine = loaded.item.rows;
  const differ = [...new Set([...mine.keys(), ...theirs.keys()])].filter(
    (key) => (mine.get(key)?.value ?? null) !== (theirs.get(key)?.value ?? null),
  );
  const side = (rows: typeof mine) =>
    differ.flatMap((key) => {
      const value = rows.get(key)?.value;
      return value ? [rowOf(key, value)] : [];
    });
  const devices = await context.database.query(
    "SELECT id, name, isRemoved FROM knapsync_devices ORDER BY id",
  );
  const { version } = loaded.item.head;
  const authors = devices.filter(
    (d) => (found.head.version[String(d.id)] ?? 0) > (version[String(d.id)] ?? 0),
  );
  const written = await writers(context, name, "main");
  const incoming = [...loaded.item.aside.values()]
    .filter((change) => change.rows.some((row) => differ.includes(row.key)))
    .map((change) => change.at ?? 0);
  const latest = (times: number[]) => (times.length ? Math.max(...times) : 0) || undefined;
  const { id } = splitItem(name);
  return {
    item: name,
    revision: revisionOf(loaded.item.head, found.head),
    kind: kind.kind,
    id,
    // A removed device can't answer, so any other may.
    canAnswer: found.mustAnswer || authors.some((d) => d.isRemoved === 1),
    canAccept: found.canAccept,
    canKeepBoth: kind.keepBoth !== undefined,
    devices: authors.map((d) => String(d.name)),
    mineAt: latest(differ.map((key) => written.get(key)?.at ?? 0)),
    theirsAt: latest(incoming),
    mine: side(mine),
    theirs: side(theirs),
  };
}

export async function questions(context: Connected): Promise<Question[]> {
  const rows = await context.database.query(
    "SELECT item FROM knapsync_items WHERE waitingJson <> '[]' ORDER BY item",
  );
  const found: Question[] = [];
  for (const row of rows) {
    const one = await questionAbout(context, String(row.item));
    if (one) found.push(one);
  }
  return found;
}

/** Applies an answer here and queues it for the other devices. */
export async function answerQuestion(
  context: Connected,
  name: string,
  choice: Choice,
  revision: string,
): Promise<void> {
  await packPending(context);
  const state = await readState(context.database);
  const kind = context.schema.kindOf(name);
  if (!state || !kind) throw new Error("There is no question to answer");
  const now = context.now();
  const loaded = await loadItem(context, name);
  const device = deviceOf(state);
  // Something was edited or arrived since the user saw the question: ask again.
  const found = question(device, loaded.item);
  if (!found || revisionOf(loaded.item.head, found.head) !== revision) return;
  const updates = answer(device, loaded.item, choice, keepBothOf(kind));
  const repaired = repair(device, loaded.item);
  if (repaired) updates.push(repaired);
  stampNew(device, loaded.item, updates, now);
  const again = restored(loaded, state, await removedDevices(context));
  if (again.length > 0) updates.push({ head: loaded.item.head, changes: again });
  state.lastChange = device.lastChange;
  const saved = saveItem(context, loaded, { writeRows: true, at: now });
  const app: SqlStatement[] = [...saved.app];
  if (!loaded.item.head.deleted && loaded.item.waiting.length === 0) {
    app.push(...(await positionStatements(context, name, loaded.positions)));
  }
  app.push(...(kind.after?.([splitItem(name).id]) ?? []));
  const own: SqlStatement[] = [...saved.state];
  for (const update of updates) {
    const values = update.changes.flatMap((change) => change.rows.map((row) => row.value));
    own.push(append(state, entryOf(name, update, await fileRefs(context, values)), now));
  }
  await context.database.batch([
    {
      sql: "INSERT INTO knapsync_guard SELECT 1 FROM knapsync_pending WHERE item = ? LIMIT 1",
      params: [name],
    },
    ...unrecorded(app),
    ...own,
    saveState(state),
  ]);
}
