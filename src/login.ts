// One-time interactive login. Run with: bun run login
// On success, prints a StringSession — paste it into .env as TG_SESSION.

import "dotenv/config";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions";
import input from "input";

const apiId = parseInt(process.env.TG_API_ID ?? "", 10);
const apiHash = process.env.TG_API_HASH ?? "";

if (!apiId || !apiHash) {
  console.error("Set TG_API_ID and TG_API_HASH in .env first (from https://my.telegram.org/apps).");
  process.exit(1);
}

const session = new StringSession("");
const client = new TelegramClient(session, apiId, apiHash, { connectionRetries: 5 });

await client.start({
  phoneNumber: async () => await input.text("Phone number (with country code, e.g. +84...): "),
  password: async () => await input.password("2FA password (if enabled, else just press Enter): "),
  phoneCode: async () => await input.text("Login code from Telegram: "),
  onError: (err) => console.error("Login error:", err),
});

const saved = client.session.save();
console.log("\n=== LOGIN SUCCESS ===");
console.log("Paste this into .env as TG_SESSION (single line, no quotes):\n");
console.log(saved);
console.log("\nThen run: bun run start");
await client.disconnect();
process.exit(0);
