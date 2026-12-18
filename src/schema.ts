/** knapsync's own tables. Everything starts with `knapsync_`, and the app's schema knows nothing
 * about them. */
export const TABLES_VERSION = 1;

export const TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS knapsync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  recording INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL,
  deviceId TEXT,
  lastChange INTEGER NOT NULL DEFAULT 0,
  triggersHash TEXT
) STRICT`,
  `CREATE TABLE IF NOT EXISTS knapsync_pending (
  tbl TEXT NOT NULL,
  part TEXT NOT NULL,
  key TEXT NOT NULL,
  item TEXT NOT NULL,
  beforeJson TEXT,
  PRIMARY KEY (tbl, part, key)
) STRICT, WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS knapsync_pending_item ON knapsync_pending(item)`,
];
