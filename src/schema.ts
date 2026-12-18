/** knapsync's own tables. Everything starts with `knapsync_`, and the app's schema knows nothing
 * about them. */
export const TABLES_VERSION = 1;

export const TABLES: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS knapsync_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  recording INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL,
  deviceId TEXT,
  name TEXT,
  lastChange INTEGER NOT NULL DEFAULT 0,
  folderJson TEXT,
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
  // Rows taken out of `pending` and not yet made into a change.
  `CREATE TABLE IF NOT EXISTS knapsync_packing (
  tbl TEXT NOT NULL,
  part TEXT NOT NULL,
  key TEXT NOT NULL,
  item TEXT NOT NULL,
  beforeJson TEXT,
  valueJson TEXT
) STRICT`,
  `CREATE INDEX IF NOT EXISTS knapsync_packing_row ON knapsync_packing(item, key)`,
  // This device's version of each item, and what it hasn't followed.
  `CREATE TABLE IF NOT EXISTS knapsync_items (
  item TEXT PRIMARY KEY,
  headJson TEXT NOT NULL,
  waitingJson TEXT NOT NULL DEFAULT '[]',
  asideJson TEXT NOT NULL DEFAULT '[]',
  positionsJson TEXT NOT NULL DEFAULT '[]'
) STRICT, WITHOUT ROWID`,
  // What each applied change replaced, so it can be taken back.
  `CREATE TABLE IF NOT EXISTS knapsync_before (
  id INTEGER PRIMARY KEY,
  item TEXT NOT NULL,
  deviceId TEXT NOT NULL,
  number INTEGER NOT NULL,
  sortOrder INTEGER NOT NULL,
  at INTEGER,
  key TEXT NOT NULL,
  beforeValue TEXT,
  beforeDevice TEXT,
  beforeNumber INTEGER
) STRICT`,
  `CREATE INDEX IF NOT EXISTS knapsync_before_item ON knapsync_before(item)`,
  // Found on every round, among records that mostly hold no text.
  `CREATE INDEX IF NOT EXISTS knapsync_before_text ON knapsync_before(item)
  WHERE beforeValue IS NOT NULL`,
  // Who wrote each row last.
  `CREATE TABLE IF NOT EXISTS knapsync_rows (
  item TEXT NOT NULL,
  key TEXT NOT NULL,
  part TEXT NOT NULL,
  deviceId TEXT NOT NULL,
  number INTEGER NOT NULL,
  sortOrder INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (item, key, part)
) STRICT, WITHOUT ROWID`,
  // This device's own folder: what it has written or still has to.
  `CREATE TABLE IF NOT EXISTS knapsync_outbox (
  seq INTEGER PRIMARY KEY,
  entryJson TEXT NOT NULL,
  size INTEGER NOT NULL,
  at INTEGER NOT NULL,
  isStored INTEGER NOT NULL DEFAULT 0
) STRICT`,
  // Read from other devices and not applied yet.
  `CREATE TABLE IF NOT EXISTS knapsync_held (
  id INTEGER PRIMARY KEY,
  deviceId TEXT NOT NULL,
  item TEXT NOT NULL,
  entryJson TEXT NOT NULL
) STRICT`,
  `CREATE TABLE IF NOT EXISTS knapsync_devices (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  isAllowed INTEGER NOT NULL DEFAULT 0,
  isRemoved INTEGER NOT NULL DEFAULT 0,
  readSeq INTEGER NOT NULL DEFAULT 0,
  readChange INTEGER NOT NULL DEFAULT 0,
  seenJson TEXT NOT NULL DEFAULT '{}',
  openedAt INTEGER NOT NULL DEFAULT 0,
  lastSeenAt INTEGER NOT NULL
) STRICT`,
  // Files in storage (isUploaded) and files whose bytes haven't arrived here (isWanted).
  `CREATE TABLE IF NOT EXISTS knapsync_files (
  hash TEXT PRIMARY KEY,
  byteSize INTEGER NOT NULL,
  isUploaded INTEGER NOT NULL DEFAULT 0,
  isWanted INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID`,
  // Changes of a device that another device's folder says it includes in its own.
  `CREATE TABLE IF NOT EXISTS knapsync_covered (
  deviceId TEXT PRIMARY KEY,
  number INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS knapsync_guard (ok INTEGER CHECK (ok = 0)) STRICT`,
];
