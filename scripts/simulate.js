// Chat with the bot in the terminal, no WhatsApp needed.
//   npm run sim
// Type messages as the customer. Pick list rows / buttons by typing their number.
// Prefix with "owner:" to send as the business owner (e.g. "owner: tomorrow").
import readline from "node:readline";
import { stdin, stdout } from "node:process";
import { createBot } from "../src/bot.js";
import { loadBusinesses } from "../src/businesses.js";
import { openDb } from "../src/db.js";
import { makeSender } from "../src/wa.js";

const CUSTOMER = "15550100010";
const OWNER = "15550100099";
process.env.OWNER_WA ||= OWNER;

const db = openDb(":memory:");
const businesses = loadBusinesses();
const send = makeSender({ token: "" });
const bot = createBot({ db, businesses, send });
let n = 0;
let choices = [];

const post = (from, content) =>
  bot.handleWebhook({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: { metadata: { phone_number_id: "SIM" }, contacts: [{ wa_id: from, profile: { name: "Sim User" } }], messages: [{ id: `sim${++n}`, from, ...content }] } }] }],
  });

function show(start) {
  for (const { payload: p } of send.sent.slice(start)) {
    const who = p.to === CUSTOMER ? "bot → you" : `bot → ${p.to === OWNER ? "owner" : p.to}`;
    if (p.type === "text") console.log(`\n[${who}] ${p.text.body}`);
    else if (p.type === "interactive") {
      const i = p.interactive;
      console.log(`\n[${who}] ${i.header ? `*${i.header.text}*\n` : ""}${i.body.text}`);
      const opts = i.type === "list" ? i.action.sections.flatMap((s) => s.rows) : i.action.buttons.map((b) => ({ id: b.reply.id, title: b.reply.title }));
      if (p.to === CUSTOMER) choices = opts.map((o) => ({ ...o, kind: i.type === "list" ? "list_reply" : "button_reply" }));
      opts.forEach((o, k) => console.log(`   ${k + 1}. ${o.title}${o.description ? `  (${o.description})` : ""}`));
    } else console.log(`\n[${who}] ${JSON.stringify(p)}`);
  }
}

const rl = readline.createInterface({ input: stdin, output: stdout, prompt: "\nyou> " });
console.log(`Simulating "${businesses.list[0].name}". Try: book, my bookings, hi. Owner: "owner: tomorrow". Ctrl+C to quit.`);
rl.prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (line) {
    if (!stdin.isTTY) console.log(line);
    const start = send.sent.length;
    const pick = /^\d+$/.test(line) ? choices[Number(line) - 1] : null;
    if (pick) await post(CUSTOMER, { type: "interactive", interactive: { type: pick.kind, [pick.kind]: { id: pick.id, title: pick.title } } });
    else if (line.startsWith("owner:")) await post(OWNER, { type: "text", text: { body: line.slice(6).trim() } });
    else await post(CUSTOMER, { type: "text", text: { body: line } });
    show(start);
  }
  rl.prompt();
}
