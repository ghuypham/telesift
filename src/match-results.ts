import { db } from "./db";
import type { MatchResult } from "./config";

// match_results stores one row per (message × rule) match produced by the LLM
// pipeline. `extracted` is the LLM-returned JSON blob whose shape is described
// in plain English inside the rule's prompt (no fixed schema). `shapeCode` is
// snapshotted at match time so deleting or renaming a rule later does not break
// historical rendering. `ruleName` is similarly denormalized for the same reason.
db.exec(`
CREATE TABLE IF NOT EXISTS match_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  messageId INTEGER NOT NULL,
  ruleId INTEGER NOT NULL,
  ruleName TEXT NOT NULL,
  shapeCode TEXT,
  reason TEXT NOT NULL DEFAULT '',
  extracted TEXT,                       -- JSON string; NULL when no extraction or parse failed
  createdAt INTEGER NOT NULL,
  UNIQUE(messageId, ruleId)
);
CREATE INDEX IF NOT EXISTS idx_match_results_message ON match_results(messageId);
`);

type MatchResultRow = {
  id: number;
  messageId: number;
  ruleId: number;
  ruleName: string;
  shapeCode: string | null;
  reason: string;
  extracted: string | null;
  createdAt: number;
};

function rowToMatchResult(row: MatchResultRow): MatchResult {
  let extracted: any = null;
  if (row.extracted) {
    try { extracted = JSON.parse(row.extracted); } catch { extracted = null; }
  }
  return {
    id: row.id,
    messageId: row.messageId,
    ruleId: row.ruleId,
    ruleName: row.ruleName,
    shapeCode: row.shapeCode,
    reason: row.reason,
    extracted,
    createdAt: row.createdAt,
  };
}

/**
 * Insert one match. `extracted` may be any JSON-serializable value or null.
 * Returns the parsed row on success, or null if a row already exists for this
 * (messageId, ruleId) pair (UNIQUE conflict — treated as idempotent no-op so
 * pipeline retries don't double-insert).
 */
export function saveMatchResult(
  messageId: number,
  ruleId: number,
  ruleName: string,
  shapeCode: string | null,
  reason: string,
  extracted: any | null,
): MatchResult | null {
  const extractedJson = extracted == null ? null : safeStringify(extracted);
  try {
    const row = db
      .query<MatchResultRow, [number, number, string, string | null, string, string | null, number]>(
        `INSERT INTO match_results
           (messageId, ruleId, ruleName, shapeCode, reason, extracted, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(messageId, ruleId, ruleName, shapeCode, reason, extractedJson, Date.now());
    return row ? rowToMatchResult(row) : null;
  } catch (e: any) {
    if (String(e?.message ?? "").includes("UNIQUE")) return null;
    throw e;
  }
}

export function getMatchResultsForMessage(messageId: number): MatchResult[] {
  const rows = db
    .query<MatchResultRow, [number]>(
      "SELECT * FROM match_results WHERE messageId = ? ORDER BY id ASC",
    )
    .all(messageId);
  return rows.map(rowToMatchResult);
}

export function getMatchResultsForMessages(messageIds: number[]): Map<number, MatchResult[]> {
  const result = new Map<number, MatchResult[]>();
  if (messageIds.length === 0) return result;
  // bun:sqlite parameter limit is high; chunked just for very long lists.
  const CHUNK = 500;
  for (let i = 0; i < messageIds.length; i += CHUNK) {
    const slice = messageIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const rows = db
      .query<MatchResultRow, number[]>(
        `SELECT * FROM match_results WHERE messageId IN (${placeholders}) ORDER BY id ASC`,
      )
      .all(...slice);
    for (const row of rows) {
      const list = result.get(row.messageId) ?? [];
      list.push(rowToMatchResult(row));
      result.set(row.messageId, list);
    }
  }
  return result;
}

// JSON.stringify can throw on circular structures from an over-eager LLM
// response; fall back to a string sentinel so the match row still saves.
function safeStringify(v: any): string {
  try { return JSON.stringify(v); }
  catch { return JSON.stringify({ _serializeError: true }); }
}
