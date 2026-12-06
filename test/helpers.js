import { openDb } from "../src/db.js";
import { createBot } from "../src/bot.js";
import { makeSender } from "../src/wa.js";

// Tue 20 Oct 2026, 08:00 local time (06:00 UTC, with the default UTC+2 offset).
export const T0 = Date.parse("2026-10-20T06:00:00Z");

export const BIZ = {
  id: "demo",
  name: "Test Salon",
  phone_number_id: "*",
  owner_wa: "15550100001",
  capacity: 1,
  slot_step: 30,
  lead_minutes: 60,
  days_ahead: 14,
  hours: { mon: ["08:00", "17:00"], tue: ["08:00", "17:00"], wed: ["08:00", "17:00"], thu: ["08:00", "17:00"], fri: ["08:00", "17:00"], sat: ["09:00", "14:00"], sun: null },
  services: [
    { id: "silk", name: "Silk press", mins: 90, price: 250 },
    { id: "cut", name: "Cut & style", mins: 60, price: 180 },
  ],
};

export function setup({ now = T0, biz = BIZ } = {}) {
  const db = openDb(":memory:");
  const send = makeSender({ token: "" });
  const clock = { now };
  const quiet = { info() {}, warn() {}, error(...a) { console.error(...a); } };
  const businesses = { list: [biz], forPhoneNumberId: () => biz };
  const bot = createBot({ db, businesses, send, log: quiet, now: () => clock.now });
  let n = 0;
  const msg = (from, content, name = "Alex") => ({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: { metadata: { phone_number_id: "PNID" }, contacts: [{ wa_id: from, profile: { name } }], messages: [{ id: `m${++n}`, from, ...content }] } }] }],
  });
  const say = (from, body) => bot.handleWebhook(msg(from, { type: "text", text: { body } }));
  const tap = (from, id) => bot.handleWebhook(msg(from, { type: "interactive", interactive: { type: "list_reply", list_reply: { id, title: id } } }));
  const press = (from, id) => bot.handleWebhook(msg(from, { type: "interactive", interactive: { type: "button_reply", button_reply: { id, title: id } } }));
  const last = () => send.sent.at(-1)?.payload;
  const rows = () => last().interactive.action.sections[0].rows;
  return { db, send, bot, clock, msg, say, tap, press, last, rows, businesses };
}
