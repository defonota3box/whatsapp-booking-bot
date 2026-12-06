import { test } from "node:test";
import assert from "node:assert/strict";
import { BIZ, T0, setup } from "./helpers.js";
import { depositFor } from "../src/payments.js";

const C = "15550100002";
const D = "15550100003";
const OWNER = "15550100001";
const PAYBIZ = {
  ...BIZ,
  payments: { mode: "deposit", deposit: 50, hold_minutes: 120, instructions: "Bank transfer to ACCOUNT-PLACEHOLDER. Ref {ref}, amount {amount}." },
};
const count = (s, where = "1=1") => s.db.prepare(`SELECT COUNT(*) n FROM bookings WHERE ${where}`).get().n;

test("deposit amount: fixed or percent", () => {
  assert.equal(depositFor(PAYBIZ, { price: 250 }), 50);
  assert.equal(depositFor({ payments: { mode: "deposit", deposit_percent: 20 } }, { price: 250 }), 50);
  assert.equal(depositFor(BIZ, { price: 250 }), null);
});

test("confirm → pending hold with payment instructions; slot held for others", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  const b = s.db.prepare("SELECT * FROM bookings").get();
  assert.equal(b.status, "pending");
  assert.equal(b.deposit, 50);
  const toCustomer = s.send.sent.at(-2).payload;
  assert.match(toCustomer.interactive.body.text, /held until 10:00/); // T0 = 08:00 + 120 min
  assert.match(toCustomer.interactive.body.text, /Ref B1, amount \$50/);
  assert.deepEqual(toCustomer.interactive.action.buttons.map((x) => x.reply.id), ["paid:1", "cxyes:1"]);
  assert.match(s.last().text.body, /deposit pending \(#1\)/);
  // someone else can't take the held slot
  await s.press(D, "ok:silk:2026-10-21:630");
  assert.equal(count(s), 1);
});

test("customer taps I've paid → owner PAID → booked and customer told", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.press(C, "paid:1");
  assert.match(s.send.sent.at(-2).payload.text.body, /will confirm your booking/);
  assert.match(s.last().text.body, /PAID 1 or REJECT 1/);
  assert.equal(s.last().to, OWNER);
  await s.say(OWNER, "tomorrow");
  assert.match(s.last().text.body, /#1 10:00.*says paid/);
  await s.say(OWNER, "PAID 1");
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "booked");
  const toCustomer = s.send.sent.at(-2).payload;
  assert.equal(toCustomer.to, C);
  assert.match(toCustomer.text.body, /Deposit received/);
  assert.match(s.last().text.body, /Confirmed #1/);
  await s.say(OWNER, "paid 1");
  assert.match(s.last().text.body, /already confirmed/);
});

test("a screenshot counts as proof of payment", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.bot.handleWebhook(s.msg(C, { type: "image", image: { id: "media1", mime_type: "image/jpeg" } }));
  assert.ok(s.db.prepare("SELECT proof_at FROM bookings").get().proof_at);
  assert.match(s.last().text.body, /Payment reported/);
});

test("owner REJECT cancels and frees the slot", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.press(C, "paid:1");
  await s.say(OWNER, "reject 1");
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "cancelled");
  assert.match(s.send.sent.at(-2).payload.text.body, /couldn't find your deposit/);
  await s.press(D, "ok:silk:2026-10-21:600");
  assert.equal(count(s, "status='pending'"), 1);
});

test("unpaid holds expire, release the slot and tell the customer", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  s.clock.now = T0 + 121 * 60_000;
  await s.bot.expireHolds();
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "expired");
  assert.match(s.last().interactive.body.text, /released/);
  await s.press(D, "ok:silk:2026-10-21:600");
  assert.equal(count(s, "status='pending'"), 1, "slot is free again");
  // a hold with reported payment never expires on its own
  await s.press(D, "paid:2");
  s.clock.now = T0 + 10 * 3600_000;
  await s.bot.expireHolds();
  assert.equal(s.db.prepare("SELECT status FROM bookings WHERE id = 2").get().status, "pending");
});

test("late payment on an expired hold whose slot was taken: owner is warned, not double-booked", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  s.clock.now = T0 + 121 * 60_000;
  await s.press(D, "ok:silk:2026-10-21:600"); // hold lapsed, D takes it (job hasn't run yet)
  await s.press(D, "paid:2");
  await s.say(OWNER, "paid 2");
  await s.press(C, "paid:1"); // C pays late
  assert.match(s.last().text.body, /after the hold expired/);
  await s.say(OWNER, "paid 1");
  assert.match(s.last().text.body, /taken by someone else/);
  assert.equal(count(s, "status='booked'"), 1);
});

test("customer can cancel a pending booking; my bookings shows it", async () => {
  const s = setup({ biz: PAYBIZ });
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.say(C, "my bookings");
  assert.match(s.rows()[0].description, /deposit pending/);
  await s.press(C, "cxyes:1");
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "cancelled");
});

test("bookings without a deposit config stay instant", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "booked");
});
