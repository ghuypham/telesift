import "dotenv/config";

export const config = {
  // Telegram + LLM credentials are now configurable from the UI (persisted in the DB settings table).
  // The env values below are only used as a first-run fallback when the DB has nothing saved yet —
  // they may all be empty without breaking startup.
  tg: {
    apiId: process.env.TG_API_ID ? parseInt(process.env.TG_API_ID, 10) : 0,
    apiHash: process.env.TG_API_HASH ?? "",
    session: process.env.TG_SESSION ?? "",
  },
  // LLM is now configurable from the UI (and persisted in the DB settings table).
  // The env values below are only used as a first-run fallback when no UI setting has been saved yet —
  // they may all be empty without breaking startup.
  llm: {
    provider: (process.env.LLM_PROVIDER ?? "anthropic").toLowerCase(),
    apiKey: process.env.LLM_API_KEY ?? "",
    model: process.env.LLM_MODEL ?? "",
    baseURL: process.env.LLM_BASE_URL ?? "",
  },
  port: parseInt(process.env.PORT ?? "5173", 10),
  dbPath: process.env.DB_PATH ?? "./data/tracker.db",
};

// "specific" is a legacy alias for "custom" — code treats them identically.
export type ChatMode = "all" | "groups" | "channels" | "dms" | "custom" | "specific";

export type Rule = {
  id: number;
  name: string;
  prompt: string;
  mode: ChatMode;
  chatIds: string;
  folderIds: string;
  enabled: number;
  shapeCode: string | null;
  createdAt: number;
};

export type MatchResult = {
  id: number;
  messageId: number;
  ruleId: number;
  ruleName: string;
  shapeCode: string | null;
  reason: string;
  extracted: any | null;
  createdAt: number;
};

export type StoredMessage = {
  id: number;
  tgMessageId: number;
  chatId: string;
  chatTitle: string;
  chatType: string;
  senderId: string;
  senderName: string;
  text: string;
  date: number;
  matchedRuleIds: string;
  matchReason: string;
  mediaPath: string;
  createdAt: number;
};
