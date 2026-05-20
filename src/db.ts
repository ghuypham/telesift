import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config, type Rule, type StoredMessage, type ChatMode } from "./config";

mkdirSync(dirname(config.dbPath), { recursive: true });

export const db = new Database(config.dbPath, { create: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");

db.exec(`
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'all',
  chatIds TEXT NOT NULL DEFAULT '',
  folderIds TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  createdAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tgMessageId INTEGER NOT NULL,
  chatId TEXT NOT NULL,
  chatTitle TEXT NOT NULL,
  chatType TEXT NOT NULL,
  senderId TEXT NOT NULL,
  senderName TEXT NOT NULL,
  text TEXT NOT NULL,
  date INTEGER NOT NULL,
  matchedRuleIds TEXT NOT NULL,
  matchReason TEXT NOT NULL DEFAULT '',
  mediaPath TEXT NOT NULL DEFAULT '',
  createdAt INTEGER NOT NULL,
  UNIQUE(tgMessageId, chatId)
);

CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chatId);

CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  type TEXT NOT NULL,
  lastSeenAt INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updatedAt INTEGER NOT NULL
);
`);

// Idempotent ALTERs for older installs.
try { db.exec("ALTER TABLE messages ADD COLUMN mediaPath TEXT NOT NULL DEFAULT ''"); } catch {}
try { db.exec("ALTER TABLE rules ADD COLUMN folderIds TEXT NOT NULL DEFAULT ''"); } catch {}
// shapeCode picks the UI renderer in public/app.js for matches against this rule.
// NULL means "no declared shape" → UI falls back to a generic key/value table.
try { db.exec("ALTER TABLE rules ADD COLUMN shapeCode TEXT"); } catch {}

export function listRules(): Rule[] {
  return db.query<Rule, []>("SELECT * FROM rules ORDER BY id DESC").all();
}

export function listEnabledRules(): Rule[] {
  return db.query<Rule, []>("SELECT * FROM rules WHERE enabled = 1").all();
}

export function createRule(
  name: string,
  prompt: string,
  mode: ChatMode,
  chatIds: string[] = [],
  folderIds: string[] = [],
  shapeCode: string | null = null,
): Rule {
  const row = db
    .query<Rule, [string, string, string, string, string, string | null, number]>(
      `INSERT INTO rules (name, prompt, mode, chatIds, folderIds, shapeCode, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(name, prompt, mode, chatIds.join(","), folderIds.join(","), shapeCode, Date.now());
  if (!row) throw new Error("Failed to create rule");
  return row;
}

export function updateRule(
  id: number,
  patch: Partial<Pick<Rule, "name" | "prompt" | "mode" | "chatIds" | "folderIds" | "enabled" | "shapeCode">>,
): void {
  const current = db.query<Rule, [number]>("SELECT * FROM rules WHERE id = ?").get(id);
  if (!current) throw new Error(`Rule ${id} not found`);
  const next = { ...current, ...patch };
  db.run(
    "UPDATE rules SET name = ?, prompt = ?, mode = ?, chatIds = ?, folderIds = ?, enabled = ?, shapeCode = ? WHERE id = ?",
    [next.name, next.prompt, next.mode, next.chatIds, next.folderIds, next.enabled, next.shapeCode, id],
  );
}

export function deleteRule(id: number): void {
  db.run("DELETE FROM rules WHERE id = ?", [id]);
}

export function saveMessage(m: Omit<StoredMessage, "id" | "createdAt">): StoredMessage | null {
  try {
    const row = db
      .query<StoredMessage, [number, string, string, string, string, string, string, number, string, string, string, number]>(
        `INSERT INTO messages
           (tgMessageId, chatId, chatTitle, chatType, senderId, senderName, text, date, matchedRuleIds, matchReason, mediaPath, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        m.tgMessageId,
        m.chatId,
        m.chatTitle,
        m.chatType,
        m.senderId,
        m.senderName,
        m.text,
        m.date,
        m.matchedRuleIds,
        m.matchReason,
        m.mediaPath,
        Date.now(),
      );
    return row;
  } catch (e: any) {
    if (String(e?.message ?? "").includes("UNIQUE")) return null;
    throw e;
  }
}

export function recentMessages(limit = 100, ruleId?: number): StoredMessage[] {
  if (ruleId) {
    return db
      .query<StoredMessage, [string, number]>(
        `SELECT * FROM messages
         WHERE (',' || matchedRuleIds || ',') LIKE ?
         ORDER BY date DESC LIMIT ?`,
      )
      .all(`%,${ruleId},%`, limit);
  }
  return db.query<StoredMessage, [number]>("SELECT * FROM messages ORDER BY date DESC LIMIT ?").all(limit);
}

export function upsertChat(id: string, title: string, type: string): void {
  db.run(
    `INSERT INTO chats (id, title, type, lastSeenAt) VALUES (?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title, type = excluded.type, lastSeenAt = excluded.lastSeenAt`,
    [id, title, type, Date.now()],
  );
}

export function listChats(): { id: string; title: string; type: string; lastSeenAt: number }[] {
  return db.query<{ id: string; title: string; type: string; lastSeenAt: number }, []>(
    "SELECT * FROM chats ORDER BY lastSeenAt DESC",
  ).all();
}

export function getSetting(key: string): string | null {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.run(
    `INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`,
    [key, value, Date.now()],
  );
}
