import { db } from "./db";

// llm_usage records one row per LLM classify() call (or cache-hit substitute)
// so the UI can show today's cost / calls / cache-hit count without polling
// the provider's dashboard. Cache hits cost $0 and have zero token counts.
db.exec(`
CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  promptTokens INTEGER NOT NULL,
  completionTokens INTEGER NOT NULL,
  estimatedCostUsd REAL NOT NULL,
  cacheHit INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_day ON llm_usage(createdAt);
`);

export function recordLlmCall(opts: {
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  cacheHit: boolean;
}): void {
  db.run(
    `INSERT INTO llm_usage (provider, model, promptTokens, completionTokens, estimatedCostUsd, cacheHit, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      opts.provider,
      opts.model,
      opts.promptTokens,
      opts.completionTokens,
      opts.estimatedCostUsd,
      opts.cacheHit ? 1 : 0,
      Date.now(),
    ],
  );
}

function startOfTodayMs(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export type TodayUsage = {
  cost: number;
  calls: number;         // LLM round-trips (cacheHit = false)
  cacheHits: number;     // cache short-circuits (cacheHit = true)
  promptTokens: number;
  completionTokens: number;
};

export function getTodayUsage(): TodayUsage {
  const since = startOfTodayMs();
  const row = db
    .query<
      { cost: number | null; calls: number | null; cacheHits: number | null; promptTokens: number | null; completionTokens: number | null },
      [number]
    >(`
      SELECT
        COALESCE(SUM(estimatedCostUsd), 0)                        AS cost,
        COALESCE(SUM(CASE WHEN cacheHit = 0 THEN 1 ELSE 0 END), 0) AS calls,
        COALESCE(SUM(CASE WHEN cacheHit = 1 THEN 1 ELSE 0 END), 0) AS cacheHits,
        COALESCE(SUM(promptTokens), 0)                            AS promptTokens,
        COALESCE(SUM(completionTokens), 0)                        AS completionTokens
      FROM llm_usage
      WHERE createdAt >= ?
    `)
    .get(since);
  return {
    cost: row?.cost ?? 0,
    calls: row?.calls ?? 0,
    cacheHits: row?.cacheHits ?? 0,
    promptTokens: row?.promptTokens ?? 0,
    completionTokens: row?.completionTokens ?? 0,
  };
}
