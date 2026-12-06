import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createBot } from "./bot.js";
import { loadBusinesses } from "./businesses.js";
import { openDb, pruneProcessed } from "./db.js";
import { startReminders } from "./reminders.js";
import { makeSender } from "./wa.js";

const MAX_BODY = 1_000_000;

export function verifySignature(rawBody, header, appSecret) {
  if (!appSecret || !header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const given = header.slice(7);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

export function createApp({ bot, appSecret, verifyToken, allowUnsigned = false, log = console }) {
  return createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      return;
    }

    // Meta's one-time webhook verification handshake.
    if (req.method === "GET" && url.pathname === "/webhook") {
      const ok = url.searchParams.get("hub.mode") === "subscribe" && verifyToken && url.searchParams.get("hub.verify_token") === verifyToken;
      if (ok) res.writeHead(200, { "Content-Type": "text/plain" }).end(url.searchParams.get("hub.challenge") ?? "");
      else res.writeHead(403).end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/webhook") {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        if (!allowUnsigned && !verifySignature(raw, req.headers["x-hub-signature-256"], appSecret)) {
          log.warn("[http] rejected webhook with bad or missing signature");
          res.writeHead(401).end();
          return;
        }
        let body;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          res.writeHead(400).end();
          return;
        }
        // Acknowledge straight away; Meta retries slow responses, and dedupe by
        // message id makes those retries harmless anyway.
        res.writeHead(200).end();
        setImmediate(() => bot.handleWebhook(body).catch((err) => log.error(`[bot] ${err.stack || err}`)));
      });
      return;
    }

    res.writeHead(404).end();
  });
}

// Run directly: node src/server.js
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { WA_APP_SECRET, WA_VERIFY_TOKEN, PORT = "8795", HOST = "127.0.0.1", ALLOW_UNSIGNED } = process.env;
  const db = openDb();
  const businesses = loadBusinesses();
  const send = makeSender();
  const bot = createBot({ db, businesses, send });
  if (send.dryRun) console.warn("[boot] WA_TOKEN not set: running in dry-run mode, nothing is sent to WhatsApp");
  if (!WA_APP_SECRET && ALLOW_UNSIGNED !== "1") console.warn("[boot] WA_APP_SECRET not set: every webhook POST will be rejected");
  createApp({ bot, appSecret: WA_APP_SECRET, verifyToken: WA_VERIFY_TOKEN, allowUnsigned: ALLOW_UNSIGNED === "1" }).listen(Number(PORT), HOST, () =>
    console.log(`[boot] booking bot listening on ${HOST}:${PORT} for ${businesses.list.length} business(es)`)
  );
  startReminders({ db, businesses, send });
  setInterval(() => bot.expireHolds().catch((err) => console.error(`[holds] ${err.stack || err}`)), 60_000).unref();
  setInterval(() => pruneProcessed(db, 7 * 24 * 3600_000), 6 * 3600_000).unref();
}
