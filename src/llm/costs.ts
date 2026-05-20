// Best-effort static USD-per-million-tokens table. Last refreshed 2026-05.
// Missing entries return 0 — the call is still recorded but the cost number is
// a lower bound. The point is awareness, not accounting; users on per-request
// budgets should still trust the provider's own dashboard.
export type ModelCost = { input: number; output: number };

export const COSTS: Record<string, Record<string, ModelCost>> = {
  anthropic: {
    "claude-haiku-4-5-20251001": { input: 1.0,  output: 5.0  },
    "claude-haiku-4-5":          { input: 1.0,  output: 5.0  },
    "claude-sonnet-4-6":         { input: 3.0,  output: 15.0 },
    "claude-opus-4-7":           { input: 15.0, output: 75.0 },
  },
  openai: {
    "gpt-4o-mini":   { input: 0.15, output: 0.60 },
    "gpt-4o":        { input: 2.50, output: 10.0 },
    "gpt-5-mini":    { input: 0.25, output: 2.00 },
    "gpt-5":         { input: 1.25, output: 10.0 },
  },
  openrouter: {
    "anthropic/claude-haiku-4.5": { input: 1.0, output: 5.0 },
  },
  gemini: {
    "gemini-2.0-flash":      { input: 0.10, output: 0.40 },
    "gemini-2.5-flash":      { input: 0.30, output: 2.50 },
    "gemini-2.0-flash-lite": { input: 0.075, output: 0.30 },
  },
  groq: {
    "llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
    "llama-3.1-8b-instant":    { input: 0.05, output: 0.08 },
  },
  deepseek: {
    "deepseek-chat":     { input: 0.27, output: 1.10 },
    "deepseek-reasoner": { input: 0.55, output: 2.19 },
  },
  // Ollama / custom self-hosted endpoints are free or unknown — record at $0.
  ollama: {},
  custom: {},
  together: {
    "meta-llama/Llama-3.3-70B-Instruct-Turbo": { input: 0.88, output: 0.88 },
  },
};

let warnedMissing = new Set<string>();

export function estimateCost(
  provider: string,
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const e = COSTS[provider]?.[model];
  if (!e) {
    const key = `${provider}/${model}`;
    if (!warnedMissing.has(key)) {
      warnedMissing.add(key);
      // Free + local providers (ollama/custom) skip this warning since the empty entry is intentional.
      if (provider !== "ollama" && provider !== "custom") {
        console.warn(`[cost] no price entry for ${key} — recording as $0. Add to src/llm/costs.ts to enable accurate accounting.`);
      }
    }
    return 0;
  }
  return (promptTokens * e.input + completionTokens * e.output) / 1_000_000;
}
