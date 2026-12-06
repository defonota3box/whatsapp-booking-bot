import { test } from "node:test";
import assert from "node:assert/strict";
import { T0, setup } from "./helpers.js";

const C = "15550100002";
const D = "15550100003";
const OWNER = "15550100001";
const BAKERY = {
  id: "bakery",
  name: "Test Bakery",
  phone_number_id: "*",
  owner_wa: OWNER,
  days_ahead: 14,
  lead_days: 1,
  capacity_per_day: { default: 3, sat: 4 },
  hours: { mon: ["08:00", "17:00"], tue: ["08:00", "17:00"], wed: ["08:00", "17:00"], thu: ["08:00", "17:00"], fri: ["08:00", "17:00"], sat: ["08:00", "13:00"], sun: null },
  pickup_windows: [
    { id: "am", start: "10:00", end: "12:00", capacity: 2 },
    { id: "pm", start: "14:00", end: "17:00" },
  ],
  products: [
    {
      id: "bday",
      name: "Birthday cake",
      price: 250,
      lead_days: 2,
      note: "What should we write on the cake?",
      photo: true,
      options: [
        { id: "size", label: "Size", choices: [{ id: "1kg", title: "1kg", price: 250 }, { id: "2kg", title: "2kg", price: 450 }] },
        { id: "flavour", label: "Flavour", choices: [{ id: "choc", title: "Chocolate" }, { id: "rv", title: "Red velvet" }] },
      ],
    },
    { id: "cup", name: "Cupcakes x12", price: 120, options: [{ id: "flavour", label: "Flavour", choices: [{ id: "van", title: "Vanilla" }] }] },
  ],
};

// Walk a cupcake order to the end for `who` on `date`, window `win`.
async function cupcakeOrder(s, who, date, win = 600) {
  await s.tap(who, "op:cup");
  await s.tap(who, "oo:flavour:van");
  await s.tap(who, `od:${date}`);
  await s.tap(who, `ow:${win}`);
  await s.press(who, "oc");
}

test("full cake order: options, note, photo, pickup day/window, confirm", async () => {
  const s = setup({ biz: BAKERY });
  await s.say(C, "order");
  assert.deepEqual(s.rows().map((r) => r.id), ["op:bday", "op:cup"]);
  assert.match(s.rows()[0].description, /from \$250 · 2 days notice/);

  await s.tap(C, "op:bday");
  assert.deepEqual(s.rows().map((r) => r.id), ["oo:size:1kg", "oo:size:2kg"]);
  await s.tap(C, "oo:size:2kg");
  assert.equal(s.rows()[0].id, "oo:flavour:choc");
  await s.tap(C, "oo:flavour:rv");
  assert.match(s.last().text.body, /write on the cake/);
  await s.say(C, "Happy 30th Neo!");
  assert.equal(s.last().interactive.action.buttons[0].reply.id, "osk");
  await s.bot.handleWebhook(s.msg(C, { type: "image", image: { id: "MEDIA9", mime_type: "image/jpeg" } }));
  // 2 days' notice from Tue → first pickup day is Thu
  assert.equal(s.rows()[0].id, "od:2026-10-22");
  await s.tap(C, "od:2026-10-22");
  assert.deepEqual(s.rows().map((r) => r.title), ["10:00–12:00", "14:00–17:00"]);
  await s.tap(C, "ow:600");
  const body = s.last().interactive.body.text;
  assert.match(body, /Size: 2kg/);
  assert.match(body, /Flavour: Red velvet/);
  assert.match(body, /"Happy 30th Neo!"/);
  assert.match(body, /\$450, pay on collection/);
  await s.press(C, "oc");

  const row = s.db.prepare("SELECT * FROM bookings").get();
  assert.equal(row.kind, "order");
  assert.equal(row.status, "booked");
  assert.deepEqual(JSON.parse(row.details), { options: [["Size", "2kg"], ["Flavour", "Red velvet"]], note: "Happy 30th Neo!", photo: "MEDIA9", price: 450 });
  const sent = s.send.sent.map((x) => x.payload);
  assert.ok(sent.some((p) => p.to === C && /Order placed! \(#1\)/.test(p.text?.body ?? "")));
  assert.ok(sent.some((p) => p.to === OWNER && /New order #1/.test(p.text?.body ?? "")));
  assert.equal(s.last().type, "image", "reference photo forwarded to owner");
  assert.equal(s.last().to, OWNER);
});

test("NONE skips the note; Skip skips the photo", async () => {
  const s = setup({ biz: BAKERY });
  await s.tap(C, "op:bday");
  await s.tap(C, "oo:size:1kg");
  await s.tap(C, "oo:flavour:choc");
  await s.say(C, "none");
  await s.press(C, "osk");
  await s.tap(C, "od:2026-10-23");
  await s.tap(C, "ow:840");
  await s.press(C, "oc");
  const d = JSON.parse(s.db.prepare("SELECT details FROM bookings").get().details);
  assert.equal(d.note, null);
  assert.equal(d.photo, null);
});

test("daily capacity and window capacity can't be exceeded", async () => {
  const s = setup({ biz: BAKERY });
  await cupcakeOrder(s, C, "2026-10-21", 600);
  await cupcakeOrder(s, D, "2026-10-21", 600);
  // morning window (capacity 2) is now full
  await s.tap(C, "op:cup");
  await s.tap(C, "oo:flavour:van");
  await s.tap(C, "od:2026-10-21");
  assert.deepEqual(s.rows().map((r) => r.title), ["14:00–17:00"]);
  await s.tap(C, "ow:840");
  await s.press(C, "oc"); // 3rd order fills the day (capacity 3)
  await s.tap(D, "op:cup");
  await s.tap(D, "oo:flavour:van");
  assert.ok(!s.rows().some((r) => r.id === "od:2026-10-21"), "full day not offered");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 3);
});

test("a day that fills up between choosing and confirming is refused", async () => {
  const s = setup({ biz: { ...BAKERY, capacity_per_day: 1 } });
  await s.tap(C, "op:cup");
  await s.tap(C, "oo:flavour:van");
  await s.tap(C, "od:2026-10-21");
  await s.tap(C, "ow:600");
  await cupcakeOrder(s, D, "2026-10-21", 840); // D takes the last spot first
  await s.press(C, "oc");
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings").get().n, 1);
  assert.match(s.send.sent.at(-2).payload.text.body, /just filled up/);
});

test("lead time, Sundays and the days list", async () => {
  const s = setup({ biz: BAKERY });
  await s.tap(C, "op:cup");
  await s.tap(C, "oo:flavour:van");
  const ids = s.rows().map((r) => r.id);
  assert.equal(ids[0], "od:2026-10-21", "cupcakes need 1 day");
  assert.ok(!ids.includes("od:2026-10-25"), "Sunday closed");
});

test("owner baking list totals and details", async () => {
  const s = setup({ biz: BAKERY });
  await cupcakeOrder(s, C, "2026-10-22", 600);
  await cupcakeOrder(s, D, "2026-10-22", 840);
  await s.say(OWNER, "thu");
  const body = s.last().text.body;
  assert.match(body, /Baking list, Thu 22 Oct: 2 order\(s\)/);
  assert.match(body, /2× Cupcakes x12, Vanilla/);
  assert.match(body, /Pickup 10:00–12:00/);
  assert.match(body, /Pickup 14:00–17:00/);
});

test("session timeout restarts the order", async () => {
  const s = setup({ biz: BAKERY });
  await s.tap(C, "op:cup");
  s.clock.now = T0 + 31 * 60_000;
  await s.tap(C, "oo:flavour:van");
  assert.match(s.send.sent.at(-2).payload.text.body, /timed out/);
  assert.equal(s.rows()[0].id, "op:bday");
});

test("my orders shows pickups; cancelling frees capacity", async () => {
  const s = setup({ biz: { ...BAKERY, capacity_per_day: 1 } });
  await cupcakeOrder(s, C, "2026-10-21", 600);
  await s.say(C, "my orders");
  assert.equal(s.rows()[0].title, "Wed 21 Oct pickup");
  await s.press(C, "cxyes:1");
  await cupcakeOrder(s, D, "2026-10-21", 600);
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM bookings WHERE status = 'booked'").get().n, 1);
});

test("product-only business: BOOK and greeting lead to ordering", async () => {
  const s = setup({ biz: BAKERY });
  await s.say(C, "hi");
  assert.deepEqual(s.last().interactive.action.buttons.map((b) => b.reply.id), ["order", "mine"]);
  await s.say(C, "book");
  assert.equal(s.rows()[0].id, "op:bday");
});

test("a typed message outside the order flow is still left for the owner", async () => {
  const s = setup({ biz: BAKERY });
  const before = s.send.sent.length;
  await s.say(C, "Do you deliver to Tlokweng?");
  assert.equal(s.send.sent.length, before);
});
