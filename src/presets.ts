import type { ChatMode } from "./config";

// Each preset bundles the rule's user-facing name, the prompt (which embeds
// the desired LLM JSON output shape inline as plain English), and a shapeCode
// that selects a UI renderer in public/app.js. The shapeCode is the contract
// between the prompt (what fields the LLM extracts) and the UI (which card
// component to render). Add new shape codes by also adding a matching
// renderer in the registry in app.js — unknown codes fall back gracefully to
// the generic key/value table.
export type Preset = {
  id: string;
  name: string;
  category: "forex" | "crypto" | "general" | "news";
  prompt: string;
  shapeCode: string | null;
  defaultMode: ChatMode;
};

// JSON shape spec for trading-signal-v1 — kept terse so prompt cache pays for
// the bulk of tokens. `entry` accepts either a single price or [min, max].
const TRADING_SHAPE = `Return an "extracted" object with this exact shape:
{ "symbol": <string|null>, "side": <"long"|"short"|null>, "entry": <number or [number, number] or null>, "sl": <number|null>, "tp": <number[]>, "timeframe": <string|null>, "confidence": <"low"|"med"|"high"> }
Use null for any field the message does not clearly state. Use [] for tp when no take-profit is given. Never invent values.`;

// JSON shape spec for news-event-v1.
const NEWS_SHAPE = `Return an "extracted" object with this exact shape:
{ "event": <string>, "country": <string|null>, "impactLevel": <"low"|"med"|"high">, "scheduledAt": <ISO-8601 string|null> }
Use null when a field is not stated.`;

export const presets: Preset[] = [
  {
    id: "xauusd-scalp",
    name: "XAUUSD scalping (M1-M5)",
    category: "forex",
    shapeCode: "trading-signal-v1",
    defaultMode: "channels",
    prompt: `XAUUSD or GOLD scalping signals with explicit entry, stop loss, and take profit on M1 or M5 timeframe. Skip news, analysis, charts without numbers, chit-chat, sales pitches, and any signal lacking a stop loss.

${TRADING_SHAPE}`,
  },
  {
    id: "xauusd-swing",
    name: "XAUUSD swing (H1+)",
    category: "forex",
    shapeCode: "trading-signal-v1",
    defaultMode: "channels",
    prompt: `XAUUSD or GOLD swing signals on H1 or higher timeframes with entry, stop loss, and take profit. Skip scalp signals, news, and chit-chat.

${TRADING_SHAPE}`,
  },
  {
    id: "crypto-futures",
    name: "Crypto futures BTC/ETH/SOL",
    category: "crypto",
    shapeCode: "trading-signal-v1",
    defaultMode: "channels",
    prompt: `BTCUSDT, ETHUSDT, or SOLUSDT futures signals with a leverage-ready entry, stop loss, at least one take profit, and an explicit side (LONG or SHORT). Skip spot DCA recommendations, news headlines, and chart commentary.

${TRADING_SHAPE}`,
  },
  {
    id: "fx-majors-no-news",
    name: "FX majors, skip news",
    category: "forex",
    shapeCode: "trading-signal-v1",
    defaultMode: "channels",
    prompt: `EURUSD, GBPUSD, USDJPY, AUDUSD, or USDCAD signals with entry, stop loss, and take profit. Skip news, central-bank commentary, sentiment posts, and opinion without trade levels.

${TRADING_SHAPE}`,
  },
  {
    id: "any-with-levels",
    name: "Any signal with entry/SL/TP",
    category: "general",
    shapeCode: "trading-signal-v1",
    defaultMode: "all",
    prompt: `Any trading signal on any asset that clearly states entry price, stop loss, and at least one take profit. Skip news, analysis, retrospectives, and screenshots without explicit levels.

${TRADING_SHAPE}`,
  },
  {
    id: "news-high-impact",
    name: "High-impact market news",
    category: "news",
    shapeCode: "news-event-v1",
    defaultMode: "channels",
    prompt: `High-impact financial market events: rate decisions, CPI/NFP releases, central-bank speeches, geopolitical events that move markets. Skip trade signals, charts, and analyst opinions.

${NEWS_SHAPE}`,
  },
];
