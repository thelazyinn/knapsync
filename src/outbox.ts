/** Entries of this device's folder, numbered and kept until they are in a file. */
import type { State } from "./context.js";
import type { SqlStatement } from "./database.js";
import type { Entry } from "./format.js";

export function append(state: State, entry: Omit<Entry, "seq">, at: number): SqlStatement {
  state.folder.seq += 1;
  const json = JSON.stringify({ seq: state.folder.seq, ...entry });
  return {
    sql: "INSERT INTO knapsync_outbox (seq, entryJson, size, at) VALUES (?, ?, ?, ?)",
    params: [state.folder.seq, json, json.length, at],
  };
}
