import { readFileSync } from "node:fs";
import { parseHHMM } from "./time.js";
import { validatePayments } from "./payments.js";
import { validateProducts } from "./orders.js";

// Loads businesses.json. Each business is keyed by the WhatsApp phone_number_id
// its messages arrive on; a business with phone_number_id "*" catches any number
// not listed (handy for the Meta test number during demos).
export function loadBusinesses(path = process.env.BUSINESSES_PATH || "businesses.json") {
  const list = JSON.parse(readFileSync(path, "utf8"));
  for (const b of list) {
    validate(b);
    // OWNER_WA lets the demo business notify whoever runs the demo without editing the file.
    if (!b.owner_wa && process.env.OWNER_WA) b.owner_wa = process.env.OWNER_WA;
  }
  return {
    list,
    forPhoneNumberId(id) {
      return list.find((b) => b.phone_number_id === id) ?? list.find((b) => b.phone_number_id === "*") ?? null;
    },
  };
}

function validate(b) {
  const where = `business "${b.id ?? "?"}"`;
  if (!b.id || !b.name || !b.phone_number_id) throw new Error(`${where}: id, name and phone_number_id are required`);
  if (!b.services?.length && !b.products?.length) throw new Error(`${where}: needs services (bookings) and/or products (orders)`);
  if ((b.services ?? []).length > 10) throw new Error(`${where}: WhatsApp lists hold 10 rows, so at most 10 services`);
  validateProducts(b);
  const ids = new Set();
  for (const s of b.services ?? []) {
    if (!s.id || !s.name || !(s.mins > 0)) throw new Error(`${where}: each service needs id, name and mins`);
    if (/[:]/.test(s.id)) throw new Error(`${where}: service id "${s.id}" must not contain ":"`);
    if (ids.has(s.id)) throw new Error(`${where}: duplicate service id "${s.id}"`);
    ids.add(s.id);
  }
  validatePayments(b);
  for (const [day, h] of Object.entries(b.hours ?? {})) {
    if (h === null) continue;
    if (!Array.isArray(h) || parseHHMM(h[0]) >= parseHHMM(h[1])) throw new Error(`${where}: bad hours for ${day}`);
  }
}
