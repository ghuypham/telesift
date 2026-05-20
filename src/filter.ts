import { config, type Rule } from "./config";
import { buildProvider, type LlmProvider } from "./llm";
import { getSetting, setSetting } from "./db";
import type { IncomingMessage } from "./telegram";
import { chatMatchesScope } from "./telegram";
import { recordLlmCall } from "./llm-usage";
import { estimateCost } from "./llm/costs";

// Lazy folder-membership lookup, injected by index.ts after TgService is created.
let folderMembership: ((chatId: string, folderId: string) => boolean) | null = null;
export function setFolderMembership(fn: (chatId: string, folderId: string) => boolean): void {
  folderMembership = fn;
}

/** Cheap scope pre-filter — NO LLM, NO network. Returns the subset of rules whose
 *  scope (mode + chatIds + folderIds) includes this chat. Call this BEFORE queueing
 *  for LLM classification so out-of-scope messages don't waste a concurrency slot
 *  or burn provider tokens. */
export function rulesInScope(msg: IncomingMessage, rules: Rule[]): Rule[] {
  return rules.filter((r) =>
    chatMatchesScope(msg, r.mode as any, r.chatIds, r.folderIds ?? "", folderMembership ?? undefined),
  );
}

export type LlmConfig = {
  provider: string;
  apiKey: string;
  model: string;
  baseURL: string;
};

const SETTINGS_KEY = "llm";

function loadInitial(): LlmConfig | null {
  const fromDb = getSetting(SETTINGS_KEY);
  if (fromDb) {
    try { return JSON.parse(fromDb) as LlmConfig; } catch {}
  }
  // Fall back to env (so anyone who already had a working .env keeps working).
  if (config.llm.apiKey) {
    return {
      provider: config.llm.provider,
      apiKey: config.llm.apiKey,
      model: config.llm.model,
      baseURL: config.llm.baseURL,
    };
  }
  return null;
}

let current: { cfg: LlmConfig; provider: LlmProvider } | null = null;

function tryBuild(cfg: LlmConfig): LlmProvider {
  return buildProvider({
    provider: cfg.provider,
    apiKey: cfg.apiKey,
    model: cfg.model,
    baseURL: cfg.baseURL,
  });
}

(function init() {
  const cfg = loadInitial();
  if (!cfg) {
    console.warn("[llm] no provider configured yet — set one via the UI (header chip) before rules will fire");
    return;
  }
  try {
    current = { cfg, provider: tryBuild(cfg) };
    console.log(`[llm] provider=${current.provider.displayName}`);
  } catch (e) {
    console.error("[llm] failed to build provider from saved/env config:", (e as Error).message);
  }
})();

export function getLlm(): LlmProvider | null {
  return current?.provider ?? null;
}

export function getLlmConfig(): LlmConfig | null {
  return current?.cfg ?? null;
}

export function saveLlmConfig(cfg: LlmConfig): { ok: true } | { ok: false; error: string } {
  try {
    const provider = tryBuild(cfg);
    setSetting(SETTINGS_KEY, JSON.stringify(cfg));
    current = { cfg, provider };
    console.log(`[llm] switched to ${provider.displayName}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function testLlmConfig(cfg: LlmConfig): Promise<{ ok: true; reply: string } | { ok: false; error: string }> {
  try {
    const provider = tryBuild(cfg);
    const { text } = await provider.classify(
      "Reply with exactly the JSON: []",
      "ping",
    );
    return { ok: true, reply: text.trim().slice(0, 200) };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export async function listLlmModels(cfg: LlmConfig): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  try {
    // listModels() hits GET /v1/models — it doesn't use the model field.
    // Supply a placeholder so buildProvider's "custom requires model" check passes;
    // the placeholder is never sent in any request.
    const provider = tryBuild({ ...cfg, model: cfg.model || "_listing_only" });
    const models = await provider.listModels();
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

export type RuleMatch = {
  ruleId: number;
  ruleName: string;
  reason: string;
  /** Free-form JSON object extracted by the LLM following the shape described
   *  inside the rule's prompt. `null` when the rule doesn't request extraction
   *  or when the LLM's response failed to parse. The match itself is preserved
   *  even when extraction fails — only the structured payload is dropped. */
  extracted: any | null;
};

export type ClassifyOutcome = {
  matches: RuleMatch[];
  /** True if the result came from the in-memory cache (no LLM call was made). */
  cacheHit: boolean;
};

const cache = new Map<string, RuleMatch[]>();
const MAX_CACHE = 5000;

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h.toString(36);
}

function rulesSignature(rules: Rule[]): string {
  return rules.map((r) => `${r.id}:${r.prompt}`).join("|");
}

function buildSystemPrompt(rules: Rule[]): string {
  const ruleLines = rules
    .map((r) => `Rule ${r.id} ("${r.name}"): ${r.prompt}`)
    .join("\n");
  return `You are a high-precision Telegram message classifier.

Given a single incoming message (which may be text, an image, or both), decide which of the rules below it matches.
If an image is attached, read any text in it (entry/SL/TP cards, charts, screenshots) and use it as part of the message content.
A message matches a rule if it is *clearly* an instance of what the rule is asking for. Reject borderline cases — false positives are worse than false negatives.

Rules:
${ruleLines}

For each rule the message matches, respond with one entry of:
  {"rule_id": <number>, "reason": "<one short clause, max 12 words>", "extracted": <object|null>}

The shape of "extracted" is described inside the rule's text — each rule may instruct you to return specific JSON fields. If the rule does not describe an extraction shape, omit "extracted" or set it to null. Never invent fields the rule did not ask for; use null for any field the message does not clearly state.

Respond with ONLY a JSON array (no prose, no markdown fences). If the message matches no rules, respond with: []`;
}

/** Classify against a pre-filtered set of in-scope rules. Callers must run
 *  rulesInScope() first; this function does NOT re-check scope.
 *  Steps: (1) check the result cache by content hash, (2) call the LLM if miss.
 *  Returns the matches along with a `cacheHit` flag so callers can update metrics. */
export async function classify(msg: IncomingMessage, eligible: Rule[]): Promise<ClassifyOutcome> {
  const llm = getLlm();
  if (!llm) {
    console.warn("[llm-skip] no provider configured — set one via the UI");
    return { matches: [], cacheHit: false };
  }
  if (eligible.length === 0) return { matches: [], cacheHit: false };

  const imageSig = (msg.images ?? [])
    .map((i) => `${i.base64.length}:${i.base64.slice(0, 32)}`)
    .join("|");
  const key = `${hash(rulesSignature(eligible))}:${hash(msg.text)}:${hash(imageSig)}`;
  const cached = cache.get(key);
  if (cached) {
    console.log(`[llm-skip] cache hit for chat "${msg.chatTitle}" (${cached.length} match${cached.length === 1 ? "" : "es"})`);
    // Cache short-circuits don't hit the provider; record a zero-token row so
    // the UI's cacheHits counter still ticks up.
    recordLlmCall({
      provider: llm.provider, model: llm.model,
      promptTokens: 0, completionTokens: 0, estimatedCostUsd: 0, cacheHit: true,
    });
    return { matches: cached, cacheHit: true };
  }
  console.log(`[llm-call] classifying chat "${msg.chatTitle}" against ${eligible.length} rule(s)`);

  let result: RuleMatch[] = [];
  try {
    const userText = msg.text
      ? `Message text:\n"""\n${msg.text.slice(0, 2000)}\n"""`
      : `(No text — image only. Read the attached image.)`;
    const { text: raw, usage } = await llm.classify(
      buildSystemPrompt(eligible),
      userText,
      (msg.images ?? []).map((i) => ({ mimeType: i.mimeType, base64: i.base64 })),
    );
    // Record the call BEFORE parsing — even if JSON parse fails downstream we
    // already paid the provider and should reflect that in cost totals.
    const promptT = usage?.promptTokens ?? 0;
    const completionT = usage?.completionTokens ?? 0;
    recordLlmCall({
      provider: llm.provider, model: llm.model,
      promptTokens: promptT, completionTokens: completionT,
      estimatedCostUsd: estimateCost(llm.provider, llm.model, promptT, completionT),
      cacheHit: false,
    });

    const json = extractJson(raw.trim() || "[]");
    const parsed = JSON.parse(json) as Array<{ rule_id: number; reason?: string; extracted?: any }>;

    result = parsed
      .map((p) => {
        const rule = eligible.find((r) => r.id === p.rule_id);
        if (!rule) return null;
        // Tolerant extracted parse: keep the match even if the structured
        // payload is malformed — only the payload is dropped, not the match.
        let extracted: any = null;
        if (p.extracted !== undefined && p.extracted !== null) {
          if (typeof p.extracted === "string") {
            try { extracted = JSON.parse(p.extracted); }
            catch { extracted = null; }
          } else if (typeof p.extracted === "object") {
            extracted = p.extracted;
          }
        }
        return {
          ruleId: rule.id,
          ruleName: rule.name,
          reason: (p.reason ?? "").slice(0, 200),
          extracted,
        };
      })
      .filter((x): x is RuleMatch => x !== null);
  } catch (e) {
    console.error("[filter] classify error:", e);
    result = [];
  }

  if (cache.size >= MAX_CACHE) {
    const drop = Math.floor(MAX_CACHE / 10);
    let i = 0;
    for (const k of cache.keys()) {
      if (i++ >= drop) break;
      cache.delete(k);
    }
  }
  cache.set(key, result);
  return { matches: result, cacheHit: false };
}

function extractJson(s: string): string {
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  if (start >= 0 && end > start) return s.slice(start, end + 1);
  return s;
}
