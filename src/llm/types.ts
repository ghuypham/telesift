export type ImageInput = { mimeType: string; base64: string };

export type ClassifyUsage = {
  promptTokens: number;
  completionTokens: number;
};

export type ClassifyResult = {
  text: string;
  /** Best-effort token counts pulled from the provider's response. Some
   *  providers (Ollama, certain custom servers) may not return usage —
   *  callers must treat undefined as "unknown, record as 0". */
  usage?: ClassifyUsage;
};

export interface LlmProvider {
  /** Display name shown in the UI (e.g. "anthropic / claude-haiku-4-5"). */
  readonly displayName: string;
  /** Provider key (e.g. "anthropic", "openai", "groq"). Used for telemetry / debugging. */
  readonly provider: string;
  /** The model id being used. */
  readonly model: string;
  /**
   * Classify by sending a (cacheable) system prompt + a per-message user turn.
   * Implementations should opt into provider-native prompt caching when available
   * (Anthropic: cache_control; OpenAI/Gemini/Groq: automatic for prompts >1024 tokens).
   * `images` may be provided to OCR/classify screenshots — provider/model must support vision
   * (Claude 3+, gpt-4o/4o-mini, gemini-*, llama-3.2-vision, llava, etc.).
   * Returns the raw text response plus best-effort token usage for cost accounting.
   */
  classify(systemPrompt: string, userMessage: string, images?: ImageInput[]): Promise<ClassifyResult>;
  /**
   * List models available on the configured account. Implementations call the provider's
   * GET /models endpoint (or equivalent SDK call). Throws if the provider doesn't support listing.
   */
  listModels(): Promise<string[]>;
}
