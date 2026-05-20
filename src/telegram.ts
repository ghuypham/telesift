import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import { NewMessage, NewMessageEvent } from "telegram/events";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config, type ChatMode } from "./config";
import { upsertChat, getSetting, setSetting } from "./db";

export type ImageAttachment = {
  webPath: string;
  filePath: string;
  mimeType: string;
  base64: string;
};

export type IncomingMessage = {
  tgMessageId: number;
  chatId: string;
  chatTitle: string;
  chatType: "group" | "channel" | "dm" | "unknown";
  senderId: string;
  senderName: string;
  text: string;
  date: number;
  images: ImageAttachment[];
};

export type MessageHandler = (msg: IncomingMessage) => void | Promise<void>;

export type TgState =
  | "idle"               // no credentials, or never connected
  | "no-session"         // credentials saved but session missing -> need login wizard
  | "starting"           // login flow kicking off
  | "awaiting_code"      // SMS / Telegram code requested
  | "awaiting_password"  // 2FA cloud password requested
  | "connected"
  | "error";

export type TgStatus = {
  state: TgState;
  username: string | null;
  error: string | null;
  apiIdSet: boolean;
  apiHashSet: boolean;
  sessionSet: boolean;
};

export type DialogInfo = {
  id: string;
  title: string;
  type: "group" | "channel" | "dm";
};

export type FolderInfo = {
  id: string;
  title: string;
  chatIds: string[];
};

const MEDIA_DIR = "./data/media";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
mkdirSync(MEDIA_DIR, { recursive: true });

const KEY_API_ID = "tg-api-id";
const KEY_API_HASH = "tg-api-hash";
const KEY_SESSION = "tg-session";

function readCreds(): { apiId: number; apiHash: string; session: string } {
  const dbApiId = getSetting(KEY_API_ID);
  const dbApiHash = getSetting(KEY_API_HASH);
  const dbSession = getSetting(KEY_SESSION);
  const apiIdStr = dbApiId ?? (config.tg.apiId ? String(config.tg.apiId) : "");
  const apiHash = dbApiHash ?? config.tg.apiHash ?? "";
  const session = dbSession ?? config.tg.session ?? "";
  return {
    apiId: apiIdStr ? parseInt(apiIdStr, 10) : 0,
    apiHash,
    session,
  };
}

export class TgService {
  private client: TelegramClient | null = null;
  private state: TgState = "idle";
  private codeResolver: ((s: string) => void) | null = null;
  private passwordResolver: ((s: string) => void) | null = null;
  private codeRejecter: ((e: Error) => void) | null = null;
  private passwordRejecter: ((e: Error) => void) | null = null;
  private lastError: string | null = null;
  private username: string | null = null;
  private onMessage: MessageHandler | null = null;
  // Cached dialog list + folder resolution. Rebuilt by refreshDialogs() on demand.
  private dialogsCache: DialogInfo[] = [];
  private foldersCache: FolderInfo[] = [];
  private folderChatSets: Map<string, Set<string>> = new Map();
  private lastDialogRefresh = 0;

  constructor() {
    const c = readCreds();
    if (!c.apiId || !c.apiHash) this.state = "idle";
    else if (!c.session) this.state = "no-session";
    else this.state = "idle"; // will move to "connected" after startWithSavedSession()
  }

  setMessageHandler(fn: MessageHandler): void {
    this.onMessage = fn;
  }

  getStatus(): TgStatus {
    const c = readCreds();
    return {
      state: this.state,
      username: this.username,
      error: this.lastError,
      apiIdSet: !!c.apiId,
      apiHashSet: !!c.apiHash,
      sessionSet: !!c.session,
    };
  }

  saveCredentials(apiId: number, apiHash: string): void {
    if (!apiId || !apiHash) throw new Error("apiId and apiHash are required");
    setSetting(KEY_API_ID, String(apiId));
    setSetting(KEY_API_HASH, apiHash);
    // Saving creds may invalidate the old session — clear it so user re-logs in
    setSetting(KEY_SESSION, "");
    if (this.state !== "connected") this.state = "no-session";
  }

  /** Try to (re)connect using the persisted session. Returns true on success. */
  async startWithSavedSession(): Promise<boolean> {
    const c = readCreds();
    if (!c.apiId || !c.apiHash) { this.state = "idle"; return false; }
    if (!c.session) { this.state = "no-session"; return false; }
    try {
      const client = new TelegramClient(
        new StringSession(c.session),
        c.apiId,
        c.apiHash,
        { connectionRetries: 5, autoReconnect: true },
      );
      client.setLogLevel("error" as any);
      await client.connect();
      const me = await client.getMe();
      this.username = (me as any).username ?? (me as any).firstName ?? "user";
      this.attachListener(client);
      this.client = client;
      this.state = "connected";
      this.lastError = null;
      console.log(`[tg] connected as @${this.username}`);
      return true;
    } catch (e) {
      this.lastError = (e as Error).message;
      this.state = "error";
      console.error("[tg] reconnect failed:", this.lastError);
      return false;
    }
  }

  /** Start login flow. Resolves when state moves past "starting" (to awaiting_code/connected/error). */
  async beginLogin(phone: string): Promise<void> {
    if (this.state === "starting" || this.state === "awaiting_code" || this.state === "awaiting_password") {
      throw new Error(`Login already in progress (state=${this.state})`);
    }
    const c = readCreds();
    if (!c.apiId || !c.apiHash) throw new Error("Save API ID and API hash first");

    const client = new TelegramClient(
      new StringSession(""),
      c.apiId,
      c.apiHash,
      { connectionRetries: 3 },
    );
    client.setLogLevel("error" as any);
    this.client = client;
    this.state = "starting";
    this.lastError = null;

    client
      .start({
        phoneNumber: async () => phone,
        phoneCode: () => {
          this.state = "awaiting_code";
          return new Promise<string>((resolve, reject) => {
            this.codeResolver = resolve;
            this.codeRejecter = reject;
          });
        },
        password: () => {
          this.state = "awaiting_password";
          return new Promise<string>((resolve, reject) => {
            this.passwordResolver = resolve;
            this.passwordRejecter = reject;
          });
        },
        onError: (err) => {
          this.lastError = (err as Error).message ?? String(err);
        },
      })
      .then(async () => {
        const saved = (client.session as StringSession).save();
        setSetting(KEY_SESSION, saved);
        const me = await client.getMe();
        this.username = (me as any).username ?? (me as any).firstName ?? "user";
        this.attachListener(client);
        this.state = "connected";
        this.lastError = null;
        console.log(`[tg] login complete — @${this.username}`);
      })
      .catch((err) => {
        this.lastError = (err as Error).message ?? String(err);
        this.state = "error";
        this.cleanupResolvers();
        console.error("[tg] login error:", this.lastError);
      });

    await this.waitForStateChange(["awaiting_code", "awaiting_password", "connected", "error"], 30_000);
  }

  async submitCode(code: string): Promise<void> {
    if (this.state !== "awaiting_code" || !this.codeResolver) throw new Error("Not awaiting code");
    const resolve = this.codeResolver;
    this.codeResolver = null; this.codeRejecter = null;
    resolve(code);
    await this.waitForStateChange(["awaiting_password", "connected", "error"], 30_000);
  }

  async submitPassword(password: string): Promise<void> {
    if (this.state !== "awaiting_password" || !this.passwordResolver) throw new Error("Not awaiting password");
    const resolve = this.passwordResolver;
    this.passwordResolver = null; this.passwordRejecter = null;
    resolve(password);
    await this.waitForStateChange(["connected", "error"], 30_000);
  }

  async refreshDialogs(): Promise<{ dialogs: DialogInfo[]; folders: FolderInfo[] }> {
    if (!this.client || this.state !== "connected") {
      throw new Error("Telegram not connected");
    }

    const dialogs = await this.client.getDialogs({});
    const dialogInfos: DialogInfo[] = [];
    const dialogById = new Map<string, any>();
    for (const d of dialogs) {
      const entity: any = d.entity;
      if (!entity) continue;
      const id = entity.id?.toString?.();
      if (!id) continue;
      const type = classifyChat(entity);
      if (type === "unknown") continue;
      dialogInfos.push({ id, title: titleOf(entity), type });
      dialogById.set(id, { entity, isUser: d.isUser, isGroup: d.isGroup, isChannel: d.isChannel });
    }
    this.dialogsCache = dialogInfos;

    // Fetch folder filters
    const folders: FolderInfo[] = [];
    const folderSets = new Map<string, Set<string>>();
    try {
      const resp: any = await this.client.invoke(new Api.messages.GetDialogFilters());
      const rawFilters: any[] = Array.isArray(resp) ? resp : (resp?.filters ?? []);
      for (const f of rawFilters) {
        if (!f || f.className === "DialogFilterDefault") continue;

        const includeIds = new Set<string>();
        const excludeIds = new Set<string>();
        for (const p of (f.includePeers ?? [])) {
          const id = peerToId(p); if (id) includeIds.add(id);
        }
        for (const p of (f.pinnedPeers ?? [])) {
          const id = peerToId(p); if (id) includeIds.add(id);
        }
        for (const p of (f.excludePeers ?? [])) {
          const id = peerToId(p); if (id) excludeIds.add(id);
        }

        const matched = new Set<string>();
        for (const d of dialogInfos) {
          if (excludeIds.has(d.id)) continue;
          if (includeIds.has(d.id)) { matched.add(d.id); continue; }
          const info = dialogById.get(d.id);
          if (!info) continue;
          if (d.type === "group" && f.groups) matched.add(d.id);
          if (d.type === "channel" && f.broadcasts) matched.add(d.id);
          if (d.type === "dm" && (f.contacts || f.nonContacts)) matched.add(d.id);
        }

        const title = typeof f.title === "string"
          ? f.title
          : (f.title?.text ?? String(f.id));
        const folderId = String(f.id);
        folders.push({ id: folderId, title, chatIds: Array.from(matched) });
        folderSets.set(folderId, matched);
      }
    } catch (e) {
      console.warn("[tg] GetDialogFilters failed:", (e as Error).message);
    }

    this.foldersCache = folders;
    this.folderChatSets = folderSets;
    this.lastDialogRefresh = Date.now();
    return { dialogs: dialogInfos, folders };
  }

  /** Returns cached dialogs; refreshes if cache is empty or stale (>5 min). */
  async getDialogs(force = false): Promise<DialogInfo[]> {
    if (force || this.dialogsCache.length === 0 || Date.now() - this.lastDialogRefresh > 5 * 60_000) {
      try { await this.refreshDialogs(); } catch (e) { /* keep stale */ }
    }
    return this.dialogsCache;
  }

  async getFolders(force = false): Promise<FolderInfo[]> {
    if (force || this.lastDialogRefresh === 0 || Date.now() - this.lastDialogRefresh > 5 * 60_000) {
      try { await this.refreshDialogs(); } catch (e) { /* keep stale */ }
    }
    return this.foldersCache;
  }

  /** Synchronous folder-membership check used by the filter pipeline. */
  chatInFolder(chatId: string, folderId: string): boolean {
    return this.folderChatSets.get(folderId)?.has(chatId) ?? false;
  }

  async logout(): Promise<void> {
    this.cleanupResolvers();
    if (this.client) {
      try { await this.client.disconnect(); } catch {}
    }
    this.client = null;
    this.username = null;
    setSetting(KEY_SESSION, "");
    const c = readCreds();
    this.state = c.apiId && c.apiHash ? "no-session" : "idle";
    this.lastError = null;
  }

  private cleanupResolvers(): void {
    if (this.codeRejecter) try { this.codeRejecter(new Error("aborted")); } catch {}
    if (this.passwordRejecter) try { this.passwordRejecter(new Error("aborted")); } catch {}
    this.codeResolver = null; this.codeRejecter = null;
    this.passwordResolver = null; this.passwordRejecter = null;
  }

  private waitForStateChange(targets: TgState[], timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        if (targets.includes(this.state)) return resolve();
        if (Date.now() - start > timeoutMs) return reject(new Error("Timeout waiting for state " + targets.join("|")));
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  private attachListener(client: TelegramClient): void {
    client.addEventHandler(async (event: NewMessageEvent) => {
      try {
        const m = event.message;
        if (!m) return;
        const images = await downloadImages(m);
        const text = (m.text ?? "").trim();
        if (!text && images.length === 0) return;

        const chat = await m.getChat();
        const sender = await m.getSender().catch(() => null);
        const chatType = classifyChat(chat);
        const chatId = chatIdOf(chat);
        const chatTitle = titleOf(chat);
        upsertChat(chatId, chatTitle, chatType);

        const incoming: IncomingMessage = {
          tgMessageId: m.id,
          chatId,
          chatTitle,
          chatType,
          senderId: sender ? idOf(sender) : "",
          senderName: senderDisplay(sender),
          text,
          date: (m.date ?? Math.floor(Date.now() / 1000)) * 1000,
          images,
        };
        if (this.onMessage) await this.onMessage(incoming);
      } catch (e) {
        console.error("[tg] handler error:", e);
      }
    }, new NewMessage({}));
  }
}

async function downloadImages(m: any): Promise<ImageAttachment[]> {
  const isPhoto = !!m.photo;
  const docMime: string | undefined = m.document?.mimeType;
  const isImageDoc = !!docMime && docMime.startsWith("image/");
  if (!isPhoto && !isImageDoc) return [];

  if (isImageDoc) {
    const size = Number(m.document.size ?? 0);
    if (size > MAX_IMAGE_BYTES) {
      console.warn(`[tg] skipping oversized image (${size} bytes) in msg ${m.id}`);
      return [];
    }
  }

  let buf: Buffer | null;
  try {
    buf = (await m.downloadMedia({})) as Buffer | null;
  } catch (e) {
    console.warn(`[tg] downloadMedia failed for msg ${m.id}:`, (e as Error).message);
    return [];
  }
  if (!buf || buf.length === 0) return [];
  if (buf.length > MAX_IMAGE_BYTES) {
    console.warn(`[tg] skipping oversized photo (${buf.length} bytes) in msg ${m.id}`);
    return [];
  }

  const mimeType = isPhoto ? "image/jpeg" : docMime!;
  const ext = mimeType.split("/")[1]?.split("+")[0] ?? "bin";
  const name = `${m.chatId?.toString?.() ?? "x"}_${m.id}.${ext}`;
  const filePath = join(MEDIA_DIR, name);
  if (!existsSync(filePath)) writeFileSync(filePath, buf);

  return [{ webPath: `/media/${name}`, filePath, mimeType, base64: buf.toString("base64") }];
}

function classifyChat(entity: any): "group" | "channel" | "dm" | "unknown" {
  if (!entity) return "unknown";
  if (entity.className === "User") return "dm";
  if (entity.className === "Chat") return "group";
  if (entity.className === "Channel") {
    if (entity.broadcast) return "channel";
    if (entity.megagroup) return "group";
    return "channel";
  }
  return "unknown";
}

function chatIdOf(entity: any): string {
  if (!entity) return "";
  return entity.id?.toString?.() ?? String(entity.id ?? "");
}

function idOf(entity: any): string {
  return entity?.id?.toString?.() ?? String(entity?.id ?? "");
}

function titleOf(entity: any): string {
  if (!entity) return "(unknown)";
  if (entity.title) return entity.title;
  const parts = [entity.firstName, entity.lastName].filter(Boolean).join(" ");
  return parts || entity.username || "(unknown)";
}

function senderDisplay(sender: any): string {
  if (!sender) return "";
  const parts = [sender.firstName, sender.lastName].filter(Boolean).join(" ");
  return parts || sender.username || sender.title || "";
}

/**
 * Decide whether a message's chat is in scope of a rule.
 * For "custom" (and the legacy alias "specific"): pass if chatId is explicitly listed OR
 * is a member of any selected Telegram folder. Empty selections behave like "all".
 */
export function chatMatchesScope(
  msg: IncomingMessage,
  mode: ChatMode,
  chatIds: string,
  folderIds: string,
  folderMembership?: (chatId: string, folderId: string) => boolean,
): boolean {
  switch (mode) {
    case "all": return true;
    case "groups": return msg.chatType === "group";
    case "channels": return msg.chatType === "channel";
    case "dms": return msg.chatType === "dm";
    case "specific":
    case "custom": {
      const chats = chatIds.split(",").map((s) => s.trim()).filter(Boolean);
      const folders = folderIds.split(",").map((s) => s.trim()).filter(Boolean);
      if (chats.length === 0 && folders.length === 0) return true; // empty custom = all
      if (chats.includes(msg.chatId)) return true;
      if (folderMembership) {
        for (const fid of folders) {
          if (folderMembership(msg.chatId, fid)) return true;
        }
      }
      return false;
    }
    default: return false;
  }
}

/** Back-compat alias for older callers. */
export function chatMatchesMode(msg: IncomingMessage, mode: ChatMode, chatIds: string): boolean {
  return chatMatchesScope(msg, mode, chatIds, "");
}

function peerToId(peer: any): string {
  if (!peer) return "";
  const raw = peer.userId ?? peer.chatId ?? peer.channelId ?? peer.id;
  return raw?.toString?.() ?? String(raw ?? "");
}
