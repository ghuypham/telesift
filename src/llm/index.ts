import { AnthropicProvider } from "./anthropic";
import { OpenAICompatProvider } from "./openai-compat";
import type { LlmProvider } from "./types";

export type ProviderKey =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "groq"
  | "gemini"
  | "deepseek"
  | "together"
  | "ollama"
  | "custom";

const PRESETS: Record<Exclude<ProviderKey, "anthropic" | "custom">, { baseURL: string; defaultModel: string }> = {
  openai: {
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-haiku-4.5",
  },
  groq: {
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
  },
  gemini: {
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.0-flash",
  },
  deepseek: {
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  together: {
    baseURL: "https://api.together.xyz/v1",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  },
  ollama: {
    baseURL: "http://localhost:11434/v1",
    defaultModel: "llama3.1:8b",
  },
};

export const ANTHROPIC_DEFAULT_MODEL = "claude-haiku-4-5-20251001";

export function buildProvider(opts: {
  provider: string;
  apiKey: string;
  model?: string;
  baseURL?: string;
}): LlmProvider {
  const provider = (opts.provider || "anthropic").toLowerCase() as ProviderKey;

  if (provider === "anthropic") {
    return new AnthropicProvider({
      apiKey: opts.apiKey,
      model: opts.model || ANTHROPIC_DEFAULT_MODEL,
      baseURL: opts.baseURL,
    });
  }

  if (provider === "custom") {
    if (!opts.baseURL) throw new Error("LLM_PROVIDER=custom requires LLM_BASE_URL");
    if (!opts.model) throw new Error("LLM_PROVIDER=custom requires LLM_MODEL");
    return new OpenAICompatProvider({
      provider: "custom",
      baseURL: opts.baseURL,
      apiKey: opts.apiKey,
      model: opts.model,
    });
  }

  const preset = PRESETS[provider as Exclude<ProviderKey, "anthropic" | "custom">];
  if (!preset) {
    throw new Error(
      `Unknown LLM_PROVIDER "${opts.provider}". Supported: anthropic, openai, openrouter, groq, gemini, deepseek, together, ollama, custom`,
    );
  }

  return new OpenAICompatProvider({
    provider,
    baseURL: opts.baseURL || preset.baseURL,
    apiKey: opts.apiKey,
    model: opts.model || preset.defaultModel,
  });
}

export type { LlmProvider };
