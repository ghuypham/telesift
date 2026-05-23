import { TgService, type IncomingMessage } from "./telegram";
import { classify, rulesInScope, setFolderMembership } from "./filter";
import { listEnabledRules, saveMessage } from "./db";
import { saveMatchResult } from "./match-results";
import { startServer, broadcastMatch, setTgService } from "./server";
import type { MatchResult } from "./config";
import {
  recordReceived,
  recordIgnored,
  recordQueued,
  recordClassifying,
  recordClassified,
  recordMatched,
  recordError,
} from "./activity";

const MAX_INFLIGHT = 6;
// Cap per-call wall time so a stalled LLM/network request can't pin a slot
// forever and starve the queue. 60s is generous for classify (typical < 3s)
// and well below provider SDK defaults (Anthropic SDK = 10min).
const LLM_TIMEOUT_MS = 60_000;
let inflight = 0;
const queue: Array<() => void> = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inflight >= MAX_INFLIGHT) await new Promise<void>((res) => queue.push(res));
  inflight++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`LLM call exceeded ${LLM_TIMEOUT_MS}ms timeout`)),
          LLM_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    inflight--;
    const next = queue.shift();
    if (next) next();
  }
}

async function handleIncoming(msg: IncomingMessage, server: ReturnType<typeof startServer>) {
  // Stage 1 — content sanity (cheap, no I/O)
  const hasText = msg.text && msg.text.trim().length >= 2;
  const hasImage = (msg.images?.length ?? 0) > 0;
  if (!hasText && !hasImage) return; // pre-pipeline: not worth tracking

  // Activity tracking starts here so the UI sees every message that reaches the pipeline
  const entry = recordReceived(msg);

  const rules = listEnabledRules();
  if (rules.length === 0) {
    recordIgnored(entry, "no rules defined");
    return;
  }

  // Stage 2 — scope pre-filter (cheap, no LLM, no queue slot)
  const eligible = rulesInScope(msg, rules);
  if (eligible.length === 0) {
    console.log(`[ignore] chat="${msg.chatTitle}" type=${msg.chatType} — no rule scope matches`);
    recordIgnored(entry, "no rule scope matches");
    return;
  }

  // Stage 3 — queue + LLM classify (only in-scope messages reach here)
  console.log(`[queue] chat="${msg.chatTitle}" type=${msg.chatType} — ${eligible.length} rule(s) in scope`);
  recordQueued(entry);
  try {
    const result = await withSlot(async () => {
      recordClassifying(entry);
      return classify(msg, eligible);
    });
    recordClassified(entry, result.cacheHit);

    if (result.matches.length === 0) return;

    const matchedNames = result.matches.map((m) => m.ruleName);
    const stored = saveMessage({
      tgMessageId: msg.tgMessageId,
      chatId: msg.chatId,
      chatTitle: msg.chatTitle,
      chatType: msg.chatType,
      senderId: msg.senderId,
      senderName: msg.senderName,
      text: msg.text,
      date: msg.date,
      matchedRuleIds: result.matches.map((m) => m.ruleId).join(","),
      matchReason: result.matches.map((m) => `[${m.ruleName}] ${m.reason}`).join(" | "),
      mediaPath: msg.images?.[0]?.webPath ?? "",
    });

    recordMatched(
      entry,
      result.matches.map((m) => m.ruleId),
      matchedNames,
      result.matches.map((m) => `[${m.ruleName}] ${m.reason}`).join(" | "),
    );

    if (stored) {
      // Persist one match_results row per (message, rule). shapeCode is
      // snapshotted from the rule so a later rule rename/delete doesn't break
      // historical rendering.
      const ruleById = new Map(rules.map((r) => [r.id, r]));
      const savedMatches: MatchResult[] = [];
      for (const m of result.matches) {
        const rule = ruleById.get(m.ruleId);
        const saved = saveMatchResult(
          stored.id,
          m.ruleId,
          m.ruleName,
          rule?.shapeCode ?? null,
          m.reason,
          m.extracted,
        );
        if (saved) savedMatches.push(saved);
      }
      // Spread stored message fields at top level so the existing UI (which
      // reads payload.matchedRuleIds / payload.matchReason / ...) keeps working
      // through Phase 4. The new `matches` array carries the shape-aware data
      // for the renderer registry to dispatch on.
      broadcastMatch(server, { ...stored, matches: savedMatches });
      console.log(`[match] "${msg.chatTitle}" -> ${matchedNames.join(", ")}`);
    }
  } catch (e) {
    const errMsg = (e as Error).message ?? String(e);
    recordError(entry, errMsg);
    console.error(`[error] chat="${msg.chatTitle}":`, errMsg);
  }
}

const tg = new TgService();
const server = startServer();
setTgService(tg);
setFolderMembership((chatId, folderId) => tg.chatInFolder(chatId, folderId));

tg.setMessageHandler((msg) => {
  handleIncoming(msg, server).catch((e) => console.error("[pipe] error:", e));
});

await tg.startWithSavedSession();

const status = tg.getStatus();
if (status.state !== "connected") {
  console.log(`[tg] not connected (state=${status.state}) — open http://localhost:5173 to set up Telegram`);
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    console.log(`\n[shutdown] ${sig}`);
    try { await tg.logout(); } catch {}
    server.stop();
    process.exit(0);
  });
}
