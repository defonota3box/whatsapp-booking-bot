import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, dayLabel, fmtMin, localNow, minutesUntil, parseDateWord } from "../src/time.js";
import { freeSlots, openDays } from "../src/slots.js";
import { setClosed } from "../src/db.js";
import { BIZ, T0, setup } from "./helpers.js";

test("local time is UTC+2", () => {
  assert.deepEqual(localNow(T0), { date: "2026-10-20", min: 8 * 60 });
  assert.equal(dayLabel("2026-10-20"), "Tue 20 Oct");
  assert.equal(addDays("2026-10-31", 1), "2026-11-01");
  assert.equal(fmtMin(9 * 60 + 5), "09:05");
  assert.equal(minutesUntil("2026-10-20", 10 * 60, T0), 120);
});

test("date words", () => {
  assert.equal(parseDateWord("today", T0), "2026-10-20");
  assert.equal(parseDateWord("tomorrow", T0), "2026-10-21");
  assert.equal(parseDateWord("sat", T0), "2026-10-24");
  assert.equal(parseDateWord("2026-11-02", T0), "2026-11-02");
  assert.equal(parseDateWord("banana", T0), null);
});

test("slots respect hours, lead time and service length", () => {
  const { db } = setup();
  const silk = BIZ.services[0];
  const today = freeSlots(db, BIZ, silk, "2026-10-20", T0);
  assert.equal(today[0], 9 * 60, "first slot is now (08:00) + 60 min lead");
  assert.equal(today.at(-1), 15 * 60 + 30, "90-min service must end by 17:00");
  const sat = freeSlots(db, BIZ, silk, "2026-10-24", T0);
  assert.equal(sat[0], 9 * 60);
  assert.equal(sat.at(-1), 12 * 60 + 30);
  assert.deepEqual(freeSlots(db, BIZ, silk, "2026-10-25", T0), [], "Sunday closed");
  assert.deepEqual(freeSlots(db, BIZ, silk, "2026-10-19", T0), [], "past day");
});

test("bookings block overlapping slots up to capacity", () => {
  const { db } = setup();
  db.prepare("INSERT INTO bookings (biz, wa, service_id, service_name, date, start_min, end_min, created) VALUES ('demo','1','silk','Silk press','2026-10-21',600,690,0)").run();
  const cut = BIZ.services[1];
  const slots = freeSlots(db, BIZ, cut, "2026-10-21", T0);
  assert.ok(slots.includes(540), "09:00-10:00 ends as booking starts");
  assert.ok(!slots.includes(570), "09:30-10:30 overlaps");
  assert.ok(!slots.includes(660), "11:00 overlaps until 11:30");
  assert.ok(slots.includes(690), "11:30 free");
  const two = { ...BIZ, capacity: 2 };
  assert.ok(freeSlots(db, two, cut, "2026-10-21", T0).includes(600), "capacity 2 allows a second chair");
});

test("closed days drop out of open days", () => {
  const { db } = setup();
  setClosed(db, "demo", "2026-10-21", true);
  const days = openDays(db, BIZ, BIZ.services[0], T0).map((d) => d.date);
  assert.ok(!days.includes("2026-10-21"));
  assert.ok(!days.includes("2026-10-25"));
  assert.ok(days.length <= 10);
});
