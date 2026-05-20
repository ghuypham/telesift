import OpenAI from "openai";
import type { LlmProvider, ImageInput, ClassifyResult } from "./types";

/**
 * OpenAI-compatible chat completions client. Works with:
 *   - OpenAI         (api.openai.com/v1)
 *   - OpenRouter     (openrouter.ai/api/v1)
 *   - Groq           (api.groq.com/openai/v1)
 *   - Google Gemini  (generativelanguage.googleapis.com/v1beta/openai)
 *   - DeepSeek       (api.deepseek.com/v1)
 *   - Together       (api.together.xyz/v1)
 *   - Ollama (local) (localhost:11434/v1)
 *   - Any other server that speaks the OpenAI chat-completions schema.
 *
 * Prompt caching is automatic on most managed providers for system prompts
 * above their threshold (typically ~1024 tokens); no client-side opt-in is needed.
 */
export class OpenAICompatProvider implements LlmProvider {
  readonly provider: string;
  readonly displayName: string;
  readonly model: string;
  private client: OpenAI;
  private apiKey: string;
  private baseURL: string;

  constructor(opts: { provider: string; baseURL: string; apiKey: string; model: string }) {
    this.provider = opts.provider;
    this.model = opts.model;
    this.displayName = `${opts.provider} / ${opts.model}`;
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL;
    this.client = new OpenAI({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async listModels(): Promise<string[]> {
    const url = `${this.baseURL.replace(/\/$/, "")}/models`;
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!r.ok) throw new Error(`${this.provider} /models -> HTTP ${r.status}: ${await r.text().catch(() => "")}`);
    const data = (await r.json()) as { data?: Array<{ id: string }>; models?: Array<{ id?: string; name?: string }> };
    // Standard OpenAI shape uses data[].id; Ollama uses models[].name; some custom servers use models[].id.
    if (data.data) return data.data.map((m) => m.id);
    if (data.models) return data.models.map((m) => m.id ?? m.name ?? "").filter(Boolean);
    return [];
  }

  async classify(systemPrompt: string, userMessage: string, images?: ImageInput[]): Promise<ClassifyResult> {
    let userContent: any;
    if (images && images.length > 0) {
      const parts: any[] = [];
      for (const img of images) {
        parts.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
        });
      }
      parts.push({ type: "text", text: userMessage });
      userContent = parts;
    } else {
      userContent = userMessage;
    }

    const resp = await this.client.chat.completions.create({
      model: this.model,
      max_tokens: 256,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    });
    const text = resp.choices[0]?.message?.content ?? "";
    // OpenAI-compat schema: resp.usage = { prompt_tokens, completion_tokens, total_tokens }
    // Ollama and some custom servers may omit usage entirely → callers treat undefined as 0.
    const u: any = (resp as any).usage;
    const usage = u
      ? { promptTokens: u.prompt_tokens ?? 0, completionTokens: u.completion_tokens ?? 0 }
      : undefined;
    return { text, usage };
  }
}
