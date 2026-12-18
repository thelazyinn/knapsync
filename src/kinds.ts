/**
 * How an app describes its data. A *kind* is one sort of thing the user knows, such as a note.
 * An *item* is one of them, written `kind:id`, and may be spread over rows of several tables.
 */
import type { SqlStatement, SqlValue } from "./database.js";

export type Columns = Record<string, SqlValue>;

export type Link = {
  column: string;
  /** The table the column points into, matched on its `id`. */
  to: string;
  /** What happens here when the target doesn't exist. */
  missing: "null" | "dropRow";
  /** SQL literals written along with the null, for columns that belong to it. */
  with?: Record<string, string>;
};

export type SyncTable = {
  table: string;
  /** Columns that identify the row on every device. Not always the primary key. */
  key: readonly string[];
  /** SQL for the id of the item a row belongs to. `$row.` stands for the row. */
  item: string;
  /** Columns that travel, and whose changes are recorded. The key columns travel anyway. */
  columns: readonly string[];
  /** Columns sent on their own that never cause a question: the newest value wins. */
  position?: readonly string[];
  /** Columns set to the time of the change when a row arrives. */
  stamp?: readonly string[];
  /** SQL literals for other required columns, used when a row is new on this device. */
  fill?: Record<string, string>;
  /** Columns worked out here from what arrived, given what the row held before. */
  derive?: (row: Columns, before: Columns | null) => Columns;
  /** Only rows matching this SQL are synced. `$row.` stands for the row. */
  where?: string;
  links?: readonly Link[];
  /** A column naming another row of the same table, which is then written first. */
  parent?: string;
  /** For rows every device already has: they are changed, never added. */
  onlyUpdate?: boolean;
};

export type RowValue = { table: string; key: SqlValue[]; values: Columns };

export type SyncKind = {
  kind: string;
  /** In the order they must be written; deletes run in reverse. The first holds the item itself. */
  tables: readonly SyncTable[];
  /**
   * What happens when two devices changed the same item.
   * "ask": the user decides. "newest": the last one wins. "never": rows are only ever added.
   */
  conflict: "ask" | "newest" | "never";
  /**
   * "deleted": gone for good, its id never comes back.
   * "wins": may come back under the same id, so the removal is a row change that beats others.
   * "value": back to the default, which is one of the choices in a question.
   */
  removal: "deleted" | "wins" | "value";
  /** Allows "keep both": turns the other side's clashing row into a second one, or null. */
  keepBoth?: (ours: RowValue, theirs: RowValue) => RowValue | null;
  /** How the app removes a whole item, when deleting its rows isn't enough. */
  delete?: (id: string) => SqlStatement[];
  /** Refreshes copies kept elsewhere after items of this kind arrived. Not recorded. */
  after?: (ids: string[]) => SqlStatement[];
  /** SQL selecting, as `id`, the items being written right now. They are left alone. */
  busy?: string;
};

/** The one table that lists the files other tables point at by their fingerprint. */
export type FileTable = {
  table: string;
  hash: string;
  /** The other columns a row needs, all of which travel. */
  columns: readonly string[];
};
