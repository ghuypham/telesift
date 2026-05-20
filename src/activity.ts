/**
 * In-memory pipeline observability.
 *
 * Every message that enters handleIncoming() gets an ActivityEntry that moves
 * through a state machine. Subscribers (WebSocket broadcaster) get notified on
 * every transition so the UI can show what the app is doing in real time.
 *
 * State machine:
 *   received ──► ignored    (out of scope — cheap drop, no LLM)
 *   received ──► queued ──► classifying ──► classified ──► [matched]
 *                                       └─► error
 *
 * Gauges (`queued`, `classifying`) are decremented on every transition out of
 * that state, including on error, so they stay accurate.
 */
import type { IncomingMessage } from "./telegram";
import { getTodayUsage, type TodayUsage } from "./llm-usage";

export type ActivityState =
  | "received"
  | "ignored"
  | "queued"
  | "classifying"
  | "classified"
  | "matched"
  | "error";

export type ActivityEntry = {
  id: string;
  tgMessageId: number;
  chatId: string;
  chatTitle: string;
  chatType: string;
  text: string;
  hasImage: boolean;
  mediaPath: string;
  receivedAt: number;
  state: ActivityState;
  // Filled at the terminal transition
  ignoredReason?: string;
  matchedRuleIds?: number[];
  matchedRuleNames?: string[];
  matchReason?: string;
  cacheHit?: boolean;
  durationMs?: number;
  error?: string;
};

export type Stats = {
  received: number;
  ignored: number;
  queued: number;        // gauge — currently waiting
  classifying: number;   // gauge — currently in-flight
  classified: number;    // total real LLM calls (cache misses)
  cacheHits: number;
  matched: number;
  errors: number;
  matchesByRule: Record<number, number>;
  startedAt: number;
};

const MAX_BUFFER = 500;
const buffer: ActivityEntry[] = []; // newest first
const byId = new Map<string, ActivityEntry>();

const stats: Stats = {
  received: 0,
  ignored: 0,
  queued: 0,
  classifying: 0,
  classified: 0,
  cacheHits: 0,
  matched: 0,
  errors: 0,
  matchesByRule: {},
  startedAt: Date.now(),
};

let nextId = 1;
function newId(): string {
  return `${Date.now().toString(36)}-${(nextId++).toString(36)}`;
}

type Listener = (entry: ActivityEntry) => void;
const listeners: Listener[] = [];
export function onActivity(l: Listener): void { listeners.push(l); }

function emit(entry: ActivityEntry): void {
  for (const l of listeners) {
    try { l(entry); } catch {}
  }
}

function upsert(entry: ActivityEntry): void {
  const existing = byId.get(entry.id);
  if (existing) {
    // Mutate in place — buffer already holds the same reference
    Object.assign(existing, entry);
    return;
  }
  byId.set(entry.id, entry);
  buffer.unshift(entry);
  while (buffer.length > MAX_BUFFER) {
    const removed = buffer.pop()!;
    byId.delete(removed.id);
  }
}

export function recordReceived(msg: IncomingMessage): ActivityEntry {
  const entry: ActivityEntry = {
    id: newId(),
    tgMessageId: msg.tgMessageId,
    chatId: msg.chatId,
    chatTitle: msg.chatTitle,
    chatType: msg.chatType,
    text: msg.text,
    hasImage: (msg.images?.length ?? 0) > 0,
    mediaPath: msg.images?.[0]?.webPath ?? "",
    receivedAt: msg.date,
    state: "received",
  };
  stats.received++;
  upsert(entry);
  emit(entry);
  return entry;
}

export function recordIgnored(entry: ActivityEntry, reason: string): void {
  entry.state = "ignored";
  entry.ignoredReason = reason;
  entry.durationMs = Date.now() - entry.receivedAt;
  stats.ignored++;
  upsert(entry);
  emit(entry);
}

export function recordQueued(entry: ActivityEntry): void {
  entry.state = "queued";
  stats.queued++;
  upsert(entry);
  emit(entry);
}

export function recordClassifying(entry: ActivityEntry): void {
  if (entry.state === "queued") stats.queued--;
  entry.state = "classifying";
  stats.classifying++;
  upsert(entry);
  emit(entry);
}

export function recordClassified(entry: ActivityEntry, cacheHit: boolean): void {
  if (entry.state === "classifying") stats.classifying--;
  entry.state = "classified";
  entry.cacheHit = cacheHit;
  entry.durationMs = Date.now() - entry.receivedAt;
  if (cacheHit) stats.cacheHits++;
  else stats.classified++;
  upsert(entry);
  emit(entry);
}

export function recordMatched(
  entry: ActivityEntry,
  matchedRuleIds: number[],
  matchedRuleNames: string[],
  matchReason: string,
): void {
  entry.state = "matched";
  entry.matchedRuleIds = matchedRuleIds;
  entry.matchedRuleNames = matchedRuleNames;
  entry.matchReason = matchReason;
  stats.matched++;
  for (const rid of matchedRuleIds) {
    stats.matchesByRule[rid] = (stats.matchesByRule[rid] ?? 0) + 1;
  }
  upsert(entry);
  emit(entry);
}

export function recordError(entry: ActivityEntry, err: string): void {
  // Decrement whatever gauge was holding this entry
  if (entry.state === "queued") stats.queued--;
  else if (entry.state === "classifying") stats.classifying--;
  entry.state = "error";
  entry.error = err;
  entry.durationMs = Date.now() - entry.receivedAt;
  stats.errors++;
  upsert(entry);
  emit(entry);
}

export function getActivity(opts: { limit?: number; state?: ActivityState | "active" } = {}): ActivityEntry[] {
  const limit = Math.min(opts.limit ?? 100, MAX_BUFFER);
  let filtered: ActivityEntry[];
  if (opts.state === "active") {
    filtered = buffer.filter((e) => e.state === "queued" || e.state === "classifying");
  } else if (opts.state) {
    filtered = buffer.filter((e) => e.state === opts.state);
  } else {
    filtered = buffer;
  }
  return filtered.slice(0, limit);
}

export function getEntry(id: string): ActivityEntry | undefined {
  return byId.get(id);
}

export function getStats(): Stats & { uptimeMs: number; today: TodayUsage } {
  return { ...stats, uptimeMs: Date.now() - stats.startedAt, today: getTodayUsage() };
}
