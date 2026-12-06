import { test } from "node:test";
import assert from "node:assert/strict";
import { T0, setup } from "./helpers.js";

const C = "15550100002"; // customer
const D = "15550100003"; // second customer
const OWNER = "15550100001";

function assertListLimits(payload) {
  const i = payload.interactive;
  assert.ok(i.action.button.length <= 20);
  const rows = i.action.sections.flatMap((s) => s.rows);
  assert.ok(rows.length >= 1 && rows.length <= 10, `rows: ${rows.length}`);
  for (const r of rows) {
    assert.ok(r.title.length <= 24, `title too long: ${r.title}`);
    assert.ok(!r.description || r.description.length <= 72);
    assert.ok(r.id.length <= 200);
  }
}

test("full booking journey", async () => {
  const s = setup();
  await s.say(C, "Book");
  assert.equal(s.last().interactive.type, "list");
  assertListLimits(s.last());
  assert.deepEqual(s.rows().map((r) => r.id), ["svc:silk", "svc:cut"]);
  assert.match(s.rows()[0].description, /90 min · \$250/);

  await s.tap(C, "svc:silk");
  assertListLimits(s.last());
  assert.equal(s.rows()[0].id, "day:silk:2026-10-20");
  assert.match(s.rows()[0].title, /^Today/);
  assert.ok(!s.rows().some((r) => r.id.endsWith("2026-10-25")), "Sunday not offered");

  await s.tap(C, "day:silk:2026-10-21");
  assertListLimits(s.last());
  const rows = s.rows();
  assert.equal(rows.length, 10);
  assert.equal(rows[0].id, "time:silk:2026-10-21:480");
  assert.equal(rows[9].title, "Later times →");

  await s.tap(C, rows[9].id);
  assertListLimits(s.last());
  assert.equal(s.rows()[0].id, "time:silk:2026-10-21:750");

  await s.tap(C, "time:silk:2026-10-21:600");
  assert.equal(s.last().interactive.type, "button");
  assert.deepEqual(s.last().interactive.action.buttons.map((b) => b.reply.id), ["ok:silk:2026-10-21:600", "chg:silk", "stop"]);

  await s.press(C, "ok:silk:2026-10-21:600");
  const booked = s.db.prepare("SELECT * FROM bookings").all();
  assert.equal(booked.length, 1);
  assert.equal(booked[0].name, "Alex");
  assert.equal(booked[0].end_min, 690);
  const toCustomer = s.send.sent.at(-2).payload;
  assert.match(toCustomer.text.body, /You're booked!/);
  assert.match(toCustomer.text.body, /Wed 21 Oct at 10:00/);
  assert.equal(s.last().to, OWNER, "owner gets notified");
  assert.match(s.last().text.body, /New booking/);
});

test("a taken slot is refused and the times are offered again", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.press(D, "ok:silk:2026-10-21:630");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 1);
  const msgs = s.send.sent.slice(-2).map((x) => x.payload);
  assert.match(msgs[0].text.body, /was just taken/);
  assert.equal(msgs[1].interactive.type, "list");
  assert.ok(!msgs[1].interactive.action.sections[0].rows.some((r) => r.id.endsWith(":630")));
});

test("tapping a time that was just taken explains and re-lists", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.tap(D, "time:silk:2026-10-21:600");
  assert.match(s.send.sent.at(-2).payload.text.body, /was just taken/);
});

test("webhook retries with the same message id are ignored", async () => {
  const s = setup();
  const body = s.msg(C, { type: "interactive", interactive: { type: "button_reply", button_reply: { id: "ok:silk:2026-10-21:600", title: "Confirm" } } });
  await s.bot.handleWebhook(body);
  const sentAfterFirst = s.send.sent.length;
  await s.bot.handleWebhook(body);
  assert.equal(s.send.sent.length, sentAfterFirst);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 1);
});

test("same customer confirming twice keeps one booking", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.press(C, "ok:silk:2026-10-21:600");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 1);
});

test("my bookings and cancel", async () => {
  const s = setup();
  await s.say(C, "my bookings");
  assert.match(s.last().interactive.body.text, /nothing upcoming/);
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.say(C, "cancel");
  const row = s.rows()[0];
  assert.equal(row.title, "Wed 21 Oct 10:00");
  await s.tap(C, row.id);
  assert.equal(s.last().interactive.action.buttons[0].reply.id, row.id.replace("cx:", "cxyes:"));
  await s.press(C, row.id.replace("cx:", "cxyes:"));
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "cancelled");
  assert.match(s.last().text.body, /Cancelled/, "owner told");
  // the freed slot is bookable again
  await s.press(D, "ok:silk:2026-10-21:600");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings WHERE status='booked'").get().n, 1);
});

test("a customer can't cancel someone else's booking", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  const id = s.db.prepare("SELECT id FROM bookings").get().id;
  await s.press(D, `cxyes:${id}`);
  assert.equal(s.db.prepare("SELECT status FROM bookings").get().status, "booked");
});

test("greeting shows the menu; unrelated chat is left for the owner", async () => {
  const s = setup();
  await s.say(C, "Hello");
  assert.equal(s.last().interactive.type, "button");
  const before = s.send.sent.length;
  await s.say(C, "Do you do wigs?");
  assert.equal(s.send.sent.length, before);
});

test("max 3 upcoming bookings per customer", async () => {
  const s = setup();
  for (const t of [480, 600, 720]) await s.press(C, `ok:cut:2026-10-22:${t}`);
  await s.press(C, "ok:cut:2026-10-22:900");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 3);
  assert.match(s.last().text.body, /already have 3/);
});

test("owner commands: day list, close, open", async () => {
  const s = setup();
  await s.press(C, "ok:silk:2026-10-21:600");
  await s.say(OWNER, "tomorrow");
  assert.match(s.last().text.body, /Wed 21 Oct: 1 booking/);
  assert.match(s.last().text.body, /10:00–11:30\s+Silk press, Alex/);
  await s.say(OWNER, "close sat");
  assert.match(s.last().text.body, /Closed Sat 24 Oct/);
  await s.tap(D, "svc:silk");
  assert.ok(!s.rows().some((r) => r.id.endsWith("2026-10-24")));
  await s.say(OWNER, "open sat");
  await s.tap(D, "svc:silk");
  assert.ok(s.rows().some((r) => r.id.endsWith("2026-10-24")));
  // a customer typing "tomorrow" gets nothing special
  const before = s.send.sent.length;
  await s.say(C, "tomorrow");
  assert.equal(s.send.sent.length, before);
});

test("same-day lead time hides slots that are too soon", async () => {
  const s = setup();
  s.clock.now = T0 + 7 * 3600_000; // 15:00 local
  await s.tap(C, "svc:silk");
  assert.ok(!s.rows().some((r) => r.id.endsWith("2026-10-20")), "today has no 90-min slot that ends by 17:00 after a 60-min lead");
});
