import { bookingsOn, isClosed } from "./db.js";
import { addDays, localNow, parseHHMM, weekdayKey } from "./time.js";

// Opening hours for a date as [openMin, closeMin], or null when closed.
export function hoursFor(biz, date) {
  const h = biz.hours?.[weekdayKey(date)];
  if (!h) return null;
  return [parseHHMM(h[0]), parseHHMM(h[1])];
}

// Start times (minutes) on `date` where `service` fits without exceeding capacity.
export function freeSlots(db, biz, service, date, nowMs = Date.now()) {
  const hours = hoursFor(biz, date);
  if (!hours || isClosed(db, biz.id, date)) return [];
  const [open, close] = hours;
  const step = biz.slot_step ?? 30;
  const capacity = biz.capacity ?? 1;
  const now = localNow(nowMs);
  const earliest = date === now.date ? now.min + (biz.lead_minutes ?? 60) : -1;
  if (date < now.date) return [];

  const booked = bookingsOn(db, biz.id, date, nowMs, "booking");
  const out = [];
  for (let s = open; s + service.mins <= close; s += step) {
    if (s < earliest) continue;
    const e = s + service.mins;
    const overlapping = booked.filter((b) => b.start_min < e && s < b.end_min).length;
    if (overlapping < capacity) out.push(s);
  }
  return out;
}

// Upcoming dates with at least one free slot, as [{ date, count }].
export function openDays(db, biz, service, nowMs = Date.now(), limit = 10) {
  const today = localNow(nowMs).date;
  const days = [];
  for (let i = 0; i < (biz.days_ahead ?? 14) && days.length < limit; i++) {
    const date = addDays(today, i);
    const count = freeSlots(db, biz, service, date, nowMs).length;
    if (count > 0) days.push({ date, count });
  }
  return days;
}

export function slotIsFree(db, biz, service, date, startMin, nowMs = Date.now()) {
  return freeSlots(db, biz, service, date, nowMs).includes(startMin);
}
