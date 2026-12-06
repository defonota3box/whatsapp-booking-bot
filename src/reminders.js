// Day-before reminders.
//  - If the customer messaged within the last 23 hours, a normal text is sent (free).
//  - Otherwise, only if REMINDER_TEMPLATE names an approved utility template, the
//    template is sent (Meta charges a small fee per template message).
//  - Otherwise the reminder is skipped and logged.
// REMINDERS=off disables the job entirely.

import { lastInbound } from "./db.js";
import { dayLabel, fmtMin, minutesUntil } from "./time.js";
import * as wa from "./wa.js";

const WINDOW_MS = 23 * 3600_000;

export function runReminders({ db, businesses, send, now = Date.now(), template = process.env.REMINDER_TEMPLATE, lang = process.env.REMINDER_LANG || "en", log = console }) {
  const due = db.prepare("SELECT * FROM bookings WHERE status = 'booked' AND reminded = 0").all();
  const jobs = [];
  for (const b of due) {
    const mins = minutesUntil(b.date, b.start_min, now);
    if (mins > 24 * 60 || mins < 60) {
      if (mins < 60) db.prepare("UPDATE bookings SET reminded = -1 WHERE id = ?").run(b.id); // too late to bother
      continue;
    }
    if (now - b.created < 60 * 60_000) continue; // just booked: the confirmation is enough
    const biz = businesses.list.find((x) => x.id === b.biz);
    if (!biz) continue;
    const pnid = biz.phone_number_id === "*" ? process.env.WA_PHONE_NUMBER_ID : biz.phone_number_id;
    if (!pnid) continue;
    const when = `${dayLabel(b.date)} at ${fmtMin(b.start_min)}`;
    let payload = null;
    if (now - lastInbound(db, b.biz, b.wa) < WINDOW_MS) {
      payload = wa.text(
        b.wa,
        b.kind === "order"
          ? `⏰ Reminder: your ${b.service_name} is ready for pickup at ${biz.name}, ${dayLabel(b.date)} ${fmtMin(b.start_min)}–${fmtMin(b.end_min)}.`
          : `⏰ Reminder: ${b.service_name} at ${biz.name}, ${when}.\n\nCan't make it? Type MY BOOKINGS to cancel.`
      );
    } else if (template) {
      payload = wa.template(b.wa, template, lang, [b.name || "there", b.service_name, when, biz.name]);
    }
    if (!payload) {
      log.info(`[reminders] skipped booking ${b.id}: outside the 24h window and no REMINDER_TEMPLATE set`);
      db.prepare("UPDATE bookings SET reminded = -1 WHERE id = ?").run(b.id);
      continue;
    }
    jobs.push(
      send(pnid, payload).then((r) => {
        db.prepare("UPDATE bookings SET reminded = ? WHERE id = ?").run(r?.ok === false ? -2 : 1, b.id);
      })
    );
  }
  return Promise.all(jobs);
}

export function startReminders(deps) {
  if (process.env.REMINDERS === "off") return;
  const tick = () => runReminders({ ...deps, now: Date.now() }).catch((err) => console.error(`[reminders] ${err.stack || err}`));
  setTimeout(tick, 15_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}
