import { file } from "bun";
import { join } from "node:path";
import { config, type ChatMode } from "./config";
import {
  listRules,
  createRule,
  updateRule,
  deleteRule,
  recentMessages,
  listChats,
} from "./db";
import { getMatchResultsForMessages } from "./match-results";
import { presets } from "./presets";
import { getLlm, getLlmConfig, saveLlmConfig, testLlmConfig, listLlmModels, type LlmConfig } from "./filter";
import type { TgService } from "./telegram";
import {
  onActivity,
  getActivity,
  getEntry,
  getStats,
  type ActivityEntry,
  type ActivityState,
} from "./activity";

let tgService: TgService | null = null;
export function setTgService(svc: TgService): void { tgService = svc; }

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const MEDIA_DIR = join(import.meta.dir, "..", "data", "media");

const CHANNEL = "matches";

// Throttle stats broadcasts so a burst of activity doesn't drown the WS
let lastStatsPush = 0;
const STATS_THROTTLE_MS = 250;

type AppServer = ReturnType<typeof startServer>;

export function startServer() {
  const server = Bun.serve({
    port: config.port,
    async fetch(req, server) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (server.upgrade(req)) return;
        return new Response("Upgrade failed", { status: 400 });
      }

      // ---------- API ----------
      if (url.pathname.startsWith("/api/")) {
        return handleApi(req, url);
      }

      // ---------- Media (downloaded Telegram images) ----------
      if (url.pathname.startsWith("/media/")) {
        const name = url.pathname.slice("/media/".length);
        // Block path traversal
        if (name.includes("..") || name.includes("/") || name.includes("\\")) {
          return new Response("Bad request", { status: 400 });
        }
        const f = file(join(MEDIA_DIR, name));
        if (await f.exists()) return new Response(f);
        return new Response("Not found", { status: 404 });
      }

      // ---------- Static ----------
      let path = url.pathname === "/" ? "/index.html" : url.pathname;
      const f = file(join(PUBLIC_DIR, path));
      if (await f.exists()) return new Response(f);
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.subscribe(CHANNEL);
        ws.send(JSON.stringify({ type: "hello", at: Date.now() }));
        ws.send(JSON.stringify({ type: "stats", payload: getStats() }));
      },
      close(ws) {
        ws.unsubscribe(CHANNEL);
      },
      message() {
        // No client -> server messages needed for v1
      },
    },
  });

  // Wire activity events to all subscribed WS clients
  onActivity((entry: ActivityEntry) => {
    server.publish(CHANNEL, JSON.stringify({ type: "activity", payload: entry }));
    const now = Date.now();
    if (now - lastStatsPush >= STATS_THROTTLE_MS) {
      lastStatsPush = now;
      server.publish(CHANNEL, JSON.stringify({ type: "stats", payload: getStats() }));
    }
  });

  // Periodic stats push for uptime ticking and gauge sync (cheap)
  setInterval(() => {
    server.publish(CHANNEL, JSON.stringify({ type: "stats", payload: getStats() }));
  }, 2000);

  console.log(`[web] http://localhost:${config.port}`);
  return server;
}

async function handleApi(req: Request, url: URL): Promise<Response> {
  const { pathname } = url;
  const method = req.method;

  try {
    if (pathname === "/api/rules" && method === "GET") {
      return json(listRules());
    }
    if (pathname === "/api/presets" && method === "GET") {
      return json(presets);
    }
    if (pathname === "/api/rules" && method === "POST") {
      const body = (await req.json()) as { name: string; prompt: string; mode: ChatMode; chatIds?: string[]; folderIds?: string[]; shapeCode?: string | null };
      if (!body.name?.trim() || !body.prompt?.trim()) {
        return json({ error: "name and prompt are required" }, 400);
      }
      const shapeCode = body.shapeCode && body.shapeCode.trim() ? body.shapeCode.trim() : null;
      const r = createRule(
        body.name.trim(),
        body.prompt.trim(),
        body.mode ?? "all",
        body.chatIds ?? [],
        body.folderIds ?? [],
        shapeCode,
      );
      return json(r, 201);
    }
    {
      const m = pathname.match(/^\/api\/rules\/(\d+)$/);
      if (m) {
        const id = parseInt(m[1], 10);
        if (method === "DELETE") {
          deleteRule(id);
          return new Response(null, { status: 204 });
        }
        if (method === "PATCH") {
          const body = (await req.json()) as any;
          if (body.chatIds && Array.isArray(body.chatIds)) body.chatIds = body.chatIds.join(",");
          if (body.folderIds && Array.isArray(body.folderIds)) body.folderIds = body.folderIds.join(",");
          if (typeof body.enabled === "boolean") body.enabled = body.enabled ? 1 : 0;
          // empty-string shapeCode collapses to NULL so the renderer falls back to generic.
          if (body.shapeCode === "" || body.shapeCode === undefined) delete body.shapeCode;
          else if (body.shapeCode !== null) body.shapeCode = String(body.shapeCode).trim() || null;
          updateRule(id, body);
          return json({ ok: true });
        }
      }
    }
    if (pathname === "/api/messages" && method === "GET") {
      const ruleId = url.searchParams.get("ruleId");
      const limit = parseInt(url.searchParams.get("limit") ?? "100", 10);
      const msgs = recentMessages(Math.min(limit, 500), ruleId ? parseInt(ruleId, 10) : undefined);
      // Embed match_results so the UI's renderer registry can dispatch on
      // shapeCode without a second round-trip.
      const matchesByMessage = getMatchResultsForMessages(msgs.map((m) => m.id));
      return json(msgs.map((m) => ({ ...m, matches: matchesByMessage.get(m.id) ?? [] })));
    }
    if (pathname === "/api/chats" && method === "GET") {
      return json(listChats());
    }
    if (pathname === "/api/config" && method === "GET") {
      const llm = getLlm();
      return json(
        llm
          ? { configured: true, provider: llm.provider, model: llm.model, displayName: llm.displayName }
          : { configured: false, provider: null, model: null, displayName: "not configured" },
      );
    }
    if (pathname === "/api/llm-config" && method === "GET") {
      const cfg = getLlmConfig();
      return json(
        cfg
          ? {
              provider: cfg.provider,
              model: cfg.model,
              baseURL: cfg.baseURL,
              apiKeySet: !!cfg.apiKey,
              apiKeyPreview: maskKey(cfg.apiKey),
            }
          : { provider: "anthropic", model: "", baseURL: "", apiKeySet: false, apiKeyPreview: "" },
      );
    }
    if (pathname === "/api/llm-config" && method === "PUT") {
      const body = (await req.json()) as Partial<LlmConfig>;
      const existing = getLlmConfig();
      const next: LlmConfig = {
        provider: (body.provider ?? existing?.provider ?? "anthropic").toLowerCase(),
        // Empty apiKey in the payload = "keep current". Allows save without re-typing the secret.
        apiKey: body.apiKey ? body.apiKey : existing?.apiKey ?? "",
        model: body.model ?? "",
        baseURL: body.baseURL ?? "",
      };
      if (!next.apiKey) return json({ error: "apiKey is required" }, 400);
      const result = saveLlmConfig(next);
      if (!result.ok) return json({ error: result.error }, 400);
      const llm = getLlm()!;
      return json({ ok: true, provider: llm.provider, model: llm.model, displayName: llm.displayName });
    }
    // ---------- Telegram setup + login wizard ----------
    if (pathname === "/api/tg-status" && method === "GET") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      return json(tgService.getStatus());
    }
    if (pathname === "/api/tg-config" && method === "PUT") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const body = (await req.json()) as { apiId?: number | string; apiHash?: string };
      const apiId = typeof body.apiId === "string" ? parseInt(body.apiId, 10) : body.apiId ?? 0;
      const apiHash = (body.apiHash ?? "").trim();
      if (!apiId || !apiHash) return json({ error: "apiId and apiHash are required" }, 400);
      try {
        tgService.saveCredentials(apiId, apiHash);
        return json(tgService.getStatus());
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
    }
    if (pathname === "/api/tg-login/start" && method === "POST") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const { phone } = (await req.json()) as { phone?: string };
      if (!phone?.trim()) return json({ error: "phone is required" }, 400);
      try {
        await tgService.beginLogin(phone.trim());
        return json(tgService.getStatus());
      } catch (e) {
        return json({ error: (e as Error).message, status: tgService.getStatus() }, 400);
      }
    }
    if (pathname === "/api/tg-login/code" && method === "POST") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const { code } = (await req.json()) as { code?: string };
      if (!code?.trim()) return json({ error: "code is required" }, 400);
      try {
        await tgService.submitCode(code.trim());
        return json(tgService.getStatus());
      } catch (e) {
        return json({ error: (e as Error).message, status: tgService.getStatus() }, 400);
      }
    }
    if (pathname === "/api/tg-login/password" && method === "POST") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const { password } = (await req.json()) as { password?: string };
      if (!password) return json({ error: "password is required" }, 400);
      try {
        await tgService.submitPassword(password);
        return json(tgService.getStatus());
      } catch (e) {
        return json({ error: (e as Error).message, status: tgService.getStatus() }, 400);
      }
    }
    if (pathname === "/api/tg-logout" && method === "POST") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      await tgService.logout();
      return json(tgService.getStatus());
    }
    if (pathname === "/api/tg-dialogs" && method === "GET") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const force = url.searchParams.get("refresh") === "1";
      try {
        const dialogs = await tgService.getDialogs(force);
        return json(dialogs);
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
    }
    // ---------- Observability ----------
    if (pathname === "/api/stats" && method === "GET") {
      return json(getStats());
    }
    if (pathname === "/api/activity" && method === "GET") {
      const limit = parseInt(url.searchParams.get("limit") ?? "100", 10);
      const stateParam = url.searchParams.get("state") as ActivityState | "active" | null;
      return json(getActivity({ limit, state: stateParam ?? undefined }));
    }
    {
      const m = pathname.match(/^\/api\/activity\/([\w-]+)$/);
      if (m && method === "GET") {
        const entry = getEntry(m[1]);
        if (!entry) return json({ error: "not found" }, 404);
        return json(entry);
      }
    }

    if (pathname === "/api/tg-folders" && method === "GET") {
      if (!tgService) return json({ error: "service not ready" }, 503);
      const force = url.searchParams.get("refresh") === "1";
      try {
        const folders = await tgService.getFolders(force);
        return json(folders);
      } catch (e) {
        return json({ error: (e as Error).message }, 400);
      }
    }

    if (pathname === "/api/llm-config/test" && method === "POST") {
      const body = (await req.json()) as Partial<LlmConfig>;
      const existing = getLlmConfig();
      const cfg: LlmConfig = {
        provider: (body.provider ?? existing?.provider ?? "anthropic").toLowerCase(),
        apiKey: body.apiKey ? body.apiKey : existing?.apiKey ?? "",
        model: body.model ?? "",
        baseURL: body.baseURL ?? "",
      };
      if (!cfg.apiKey) return json({ ok: false, error: "apiKey is required" }, 400);
      const result = await testLlmConfig(cfg);
      return json(result, result.ok ? 200 : 400);
    }
    if (pathname === "/api/llm-config/models" && method === "POST") {
      const body = (await req.json()) as Partial<LlmConfig>;
      const existing = getLlmConfig();
      const cfg: LlmConfig = {
        provider: (body.provider ?? existing?.provider ?? "anthropic").toLowerCase(),
        apiKey: body.apiKey ? body.apiKey : existing?.apiKey ?? "",
        model: body.model ?? "",
        baseURL: body.baseURL ?? "",
      };
      if (!cfg.apiKey) return json({ ok: false, error: "apiKey is required" }, 400);
      const result = await listLlmModels(cfg);
      return json(result, result.ok ? 200 : 400);
    }
    return json({ error: "Not found" }, 404);
  } catch (e: any) {
    console.error("[api] error:", e);
    return json({ error: e?.message ?? "internal error" }, 500);
  }
}

function maskKey(k: string): string {
  if (!k) return "";
  if (k.length <= 8) return "***";
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function broadcastMatch(server: AppServer, payload: unknown): void {
  server.publish(CHANNEL, JSON.stringify({ type: "match", payload }));
}
