import Anthropic from "@anthropic-ai/sdk";
import type { LlmProvider, ImageInput, ClassifyResult } from "./types";

export class AnthropicProvider implements LlmProvider {
  readonly provider = "anthropic";
  readonly displayName: string;
  readonly model: string;
  private client: Anthropic;
  private apiKey: string;
  private baseURL: string;

  constructor(opts: { apiKey: string; model: string; baseURL?: string }) {
    this.model = opts.model;
    this.displayName = `anthropic / ${opts.model}`;
    this.apiKey = opts.apiKey;
    this.baseURL = opts.baseURL || "https://api.anthropic.com";
    this.client = new Anthropic({ apiKey: opts.apiKey, baseURL: opts.baseURL });
  }

  async listModels(): Promise<string[]> {
    const url = `${this.baseURL.replace(/\/$/, "")}/v1/models?limit=100`;
    const r = await fetch(url, {
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
    });
    if (!r.ok) throw new Error(`Anthropic /v1/models -> HTTP ${r.status}: ${await r.text().catch(() => "")}`);
    const data = (await r.json()) as { data: Array<{ id: string }> };
    return data.data.map((m) => m.id);
  }

  async classify(systemPrompt: string, userMessage: string, images?: ImageInput[]): Promise<ClassifyResult> {
    const content: any[] = [];
    if (images && images.length > 0) {
      for (const img of images) {
        content.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.base64 },
        });
      }
    }
    content.push({ type: "text", text: userMessage });

    const resp = await this.client.messages.create({
      model: this.model,
      max_tokens: 256,
      system: [
        {
          type: "text",
          text: systemPrompt,
          cache_control: { type: "ephemeral" },
        } as any,
      ],
      messages: [{ role: "user", content }],
    });
    const block = resp.content.find((b) => b.type === "text");
    const text = block && block.type === "text" ? block.text : "";
    // Anthropic returns input/output tokens; cache-relevant tokens (creation/read)
    // also live on usage but for cost we sum input + cache-creation (full price)
    // and cache-read (still counts toward input billing at ~10% discount). We
    // collapse to a single promptTokens for accounting simplicity.
    const u: any = (resp as any).usage ?? {};
    const promptTokens =
      (u.input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0);
    const completionTokens = u.output_tokens ?? 0;
    return { text, usage: { promptTokens, completionTokens } };
  }
}
