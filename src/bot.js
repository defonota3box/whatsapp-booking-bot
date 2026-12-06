// Conversation logic. Every list row and button carries everything needed to act
// on it in its id (service, date, time), so a tap on an old message still works
// and nothing depends on server-side session state.

import { bookingsOn, expiredHolds, getBooking, markProcessed, setClosed, touchCustomer, upcomingFor } from "./db.js";
import { depositFor, holdMinutes, paymentInstructions, refFor } from "./payments.js";
import { freeSlots, openDays, slotIsFree } from "./slots.js";
import { dayLabel, fmtMin, localNow, minutesUntil, parseDateWord } from "./time.js";
import * as wa from "./wa.js";
import { createOrders } from "./orders.js";

const MAX_ACTIVE_BOOKINGS = 3;

const RX = {
  greet: /^\s*(hi|hello|hey|hie|good (morning|afternoon|evening)|menu|help|start)\b/i,
  book: /^\s*(book|booking|bookings|appointment|appt|make a booking|reserve)\b/i,
  mine: /\b(my (booking|bookings|appointment|appointments|order|orders))\b|^\s*status\s*$/i,
  order: /^\s*(order|place an order|i want to order|cake|cakes)\b/i,
  cancel: /^\s*cancel\b/i,
};

export function createBot({ db, businesses, send, log = console, now = () => Date.now() }) {
  // The owner is messaged from whichever number the business last received on
  // (matters for the "*" catch-all business used with the Meta test number).
  const lastPnid = new Map();

  async function handleWebhook(body) {
    if (body?.object !== "whatsapp_business_account") return;
    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value ?? {};
        const pnid = value.metadata?.phone_number_id;
        const biz = businesses.forPhoneNumberId(pnid);
        if (!biz || !value.messages) continue;
        const names = Object.fromEntries((value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
        for (const msg of value.messages) {
          if (!markProcessed(db, msg.id, now())) continue;
          try {
            await handleMessage({ biz, pnid, msg, name: names[msg.from] });
          } catch (err) {
            log.error(`[bot] failed on message ${msg.id}: ${err.stack || err}`);
          }
        }
      }
    }
  }

  async function handleMessage({ biz, pnid, msg, name }) {
    const from = msg.from;
    const out = (payload) => send(pnid, payload);
    lastPnid.set(biz.id, pnid);
    touchCustomer(db, biz.id, from, name, now());

    if (msg.type === "interactive") {
      const reply = msg.interactive?.list_reply ?? msg.interactive?.button_reply;
      if (reply?.id) return onChoice({ biz, from, name, id: reply.id, out });
      return;
    }
    if (await orders.onInput({ biz, from, msg, out })) return;
    if (msg.type === "image" || msg.type === "document") {
      // Treated as proof of payment when the customer has a deposit outstanding.
      const pending = latestPending(biz, from);
      if (pending) return customerPaid({ biz, from, bookingId: pending.id, out });
      return;
    }
    if (msg.type !== "text") return;
    const textBody = msg.text?.body ?? "";

    if (isOwner(biz, from) && (await ownerCommand({ biz, from, textBody, out }))) return;
    if (RX.order.test(textBody) && biz.products?.length) return orders.start({ biz, from, out });
    if (RX.book.test(textBody)) return biz.services?.length ? askService({ biz, from, out }) : biz.products?.length ? orders.start({ biz, from, out }) : undefined;
    if (RX.mine.test(textBody) || RX.cancel.test(textBody)) return showMine({ biz, from, out });
    if (RX.greet.test(textBody) && biz.menu_on_greeting !== false) return menu({ biz, from, out });
    // Anything else is left for the business owner to answer personally.
  }

  async function onChoice({ biz, from, name, id, out }) {
    if (orders.isOrderChoice(id)) return orders.onChoice({ biz, from, name, id, out });
    const [kind, ...rest] = id.split(":");
    const service = (sid) => (biz.services ?? []).find((s) => s.id === sid);
    switch (kind) {
      case "order":
        return orders.start({ biz, from, out });
      case "book":
        return askService({ biz, from, out });
      case "mine":
        return showMine({ biz, from, out });
      case "svc": {
        const svc = service(rest[0]);
        return svc ? askDay({ biz, from, svc, out }) : askService({ biz, from, out });
      }
      case "day": {
        const svc = service(rest[0]);
        return svc ? askTime({ biz, from, svc, date: rest[1], offset: 0, out }) : askService({ biz, from, out });
      }
      case "more": {
        const svc = service(rest[0]);
        return svc ? askTime({ biz, from, svc, date: rest[1], offset: Number(rest[2]) || 0, out }) : askService({ biz, from, out });
      }
      case "time": {
        const svc = service(rest[0]);
        if (!svc) return askService({ biz, from, out });
        return askConfirm({ biz, from, svc, date: rest[1], start: Number(rest[2]), out });
      }
      case "ok": {
        const svc = service(rest[0]);
        if (!svc) return askService({ biz, from, out });
        return confirm({ biz, from, name, svc, date: rest[1], start: Number(rest[2]), out });
      }
      case "chg": {
        const svc = service(rest[0]);
        return svc ? askDay({ biz, from, svc, out }) : askService({ biz, from, out });
      }
      case "stop":
        return out(wa.text(from, "No problem, nothing was booked. Type BOOK any time to start again."));
      case "cx":
        return askCancel({ biz, from, bookingId: Number(rest[0]), out });
      case "cxyes":
        return cancel({ biz, from, bookingId: Number(rest[0]), out });
      case "paid":
        return customerPaid({ biz, from, bookingId: Number(rest[0]), out });
      case "keep":
        return out(wa.text(from, "Great, your booking stays as it is. See you then!"));
      default:
        log.warn(`[bot] unknown choice id "${id}"`);
    }
  }

  function menu({ biz, from, out }) {
    const btns = [];
    if (biz.services?.length) btns.push({ id: "book", title: "Book appointment" });
    if (biz.products?.length) btns.push({ id: "order", title: "Place an order" });
    btns.push({ id: "mine", title: biz.services?.length && biz.products?.length ? "My bookings/orders" : biz.services?.length ? "My bookings" : "My orders" });
    return out(
      wa.buttons(from, {
        body: `Hello! Welcome to ${biz.name}. What would you like to do?`,
        footer: biz.services?.length ? "Or type BOOK any time" : "Or type ORDER any time",
        buttons: btns,
      })
    );
  }

  function askService({ biz, from, out }) {
    const cur = biz.currency ?? "$";
    return out(
      wa.list(from, {
        header: biz.name,
        body: "Which service would you like to book?",
        button: "Choose service",
        sectionTitle: "Services",
        rows: biz.services.map((s) => ({
          id: `svc:${s.id}`,
          title: s.name,
          description: [`${s.mins} min`, s.price != null ? `${cur}${s.price}` : null, s.note].filter(Boolean).join(" · "),
        })),
      })
    );
  }

  function askDay({ biz, from, svc, out }) {
    const days = openDays(db, biz, svc, now());
    if (!days.length) {
      return out(wa.text(from, `Sorry, ${svc.name} is fully booked for the next ${biz.days_ahead ?? 14} days.${biz.phone ? ` Please call us on ${biz.phone}.` : ""}`));
    }
    const today = localNow(now()).date;
    return out(
      wa.list(from, {
        body: `${svc.name} (${svc.mins} min). Which day suits you?`,
        button: "Choose day",
        sectionTitle: "Available days",
        rows: days.map((d) => ({
          id: `day:${svc.id}:${d.date}`,
          title: d.date === today ? `Today, ${dayLabel(d.date)}` : dayLabel(d.date),
          description: `${d.count} time${d.count === 1 ? "" : "s"} free`,
        })),
      })
    );
  }

  async function askTime({ biz, from, svc, date, offset, out }) {
    const slots = freeSlots(db, biz, svc, date, now());
    if (!slots.length) {
      await out(wa.text(from, `Sorry, ${dayLabel(date)} has just filled up. Here are the other days:`));
      return askDay({ biz, from, svc, out });
    }
    const page = slots.slice(offset);
    const hasMore = page.length > 10;
    const shown = hasMore ? page.slice(0, 9) : page;
    const rows = shown.map((s) => ({ id: `time:${svc.id}:${date}:${s}`, title: fmtMin(s), description: `until ${fmtMin(s + svc.mins)}` }));
    if (hasMore) rows.push({ id: `more:${svc.id}:${date}:${offset + 9}`, title: "Later times →", description: `From ${fmtMin(page[9])}` });
    return out(
      wa.list(from, {
        body: `${svc.name} on ${dayLabel(date)}. Pick a start time:`,
        button: "Choose time",
        sectionTitle: dayLabel(date),
        rows,
      })
    );
  }

  async function askConfirm({ biz, from, svc, date, start, out }) {
    if (!slotIsFree(db, biz, svc, date, start, now())) {
      await out(wa.text(from, `Sorry, ${fmtMin(start)} on ${dayLabel(date)} was just taken.`));
      return askTime({ biz, from, svc, date, offset: 0, out });
    }
    return out(
      wa.buttons(from, {
        body: `Please confirm:\n\n${summary(biz, svc, date, start)}`,
        buttons: [
          { id: `ok:${svc.id}:${date}:${start}`, title: "Confirm" },
          { id: `chg:${svc.id}`, title: "Change time" },
          { id: "stop", title: "Cancel" },
        ],
      })
    );
  }

  async function confirm({ biz, from, name, svc, date, start, out }) {
    const today = localNow(now()).date;
    if (upcomingFor(db, biz.id, from, today, now()).length >= MAX_ACTIVE_BOOKINGS) {
      return out(wa.text(from, `You already have ${MAX_ACTIVE_BOOKINGS} upcoming bookings. Type MY BOOKINGS to see or cancel one first.`));
    }
    // Re-check and insert in one write transaction, so two people tapping Confirm
    // on the same slot can't both get it.
    let bookingId = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const dup = db
        .prepare("SELECT id FROM bookings WHERE biz = ? AND wa = ? AND date = ? AND start_min = ? AND service_id = ? AND status IN ('booked', 'pending')")
        .get(biz.id, from, date, start, svc.id);
      if (dup) {
        bookingId = dup.id;
      } else if (slotIsFree(db, biz, svc, date, start, now())) {
        const deposit = depositFor(biz, svc);
        bookingId = Number(
          db
            .prepare(
              `INSERT INTO bookings (biz, wa, name, service_id, service_name, date, start_min, end_min, created, status, deposit, hold_until)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              biz.id, from, name ?? null, svc.id, svc.name, date, start, start + svc.mins, now(),
              deposit ? "pending" : "booked", deposit ?? null, deposit ? now() + holdMinutes(biz) * 60_000 : null
            ).lastInsertRowid
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    if (!bookingId) {
      await out(wa.text(from, `Sorry, ${fmtMin(start)} on ${dayLabel(date)} was just taken.`));
      return askTime({ biz, from, svc, date, offset: 0, out });
    }
    const b = getBooking(db, bookingId);
    if (b.status === "pending") return askDeposit({ biz, from, b, svc, out });
    await out(
      wa.text(
        from,
        `✅ You're booked!\n\n${summary(biz, svc, date, start)}${biz.address ? `\n📍 ${biz.address}` : ""}\n\nNeed to change it? Type MY BOOKINGS.`
      )
    );
    return notifyOwner(biz, `🆕 New booking: ${name || "Customer"} (+${from})\n${svc.name}, ${dayLabel(date)} at ${fmtMin(start)}`);
  }

  // ---- deposits ----
  async function askDeposit({ biz, from, b, svc, out }) {
    const cur = biz.currency ?? "$";
    const until = fmtMin(localNow(b.hold_until).min);
    await out(
      wa.buttons(from, {
        body:
          `⏳ Almost done! Your slot is held until ${until}.\n\n${summary(biz, svc, b.date, b.start_min)}\n\n` +
          `To confirm it, pay a ${cur}${b.deposit} deposit:\n${paymentInstructions(biz, b)}` +
          (String(biz.payments?.instructions ?? "").includes("{ref}") ? "\n\n" : `\nReference: *${refFor(b)}*\n\n`) +
          `Then tap *I've paid* (or send a screenshot of your proof of payment).`,
        buttons: [
          { id: `paid:${b.id}`, title: "I've paid" },
          { id: `cxyes:${b.id}`, title: "Cancel booking" },
        ],
      })
    );
    return notifyOwner(
      biz,
      `🆕 New booking, deposit pending (#${b.id}): ${b.name || "Customer"} (+${from})\n${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}\nHeld until ${until}.`
    );
  }

  function latestPending(biz, from) {
    return db
      .prepare("SELECT * FROM bookings WHERE biz = ? AND wa = ? AND status IN ('pending', 'expired') AND proof_at IS NULL ORDER BY created DESC LIMIT 1")
      .get(biz.id, from);
  }

  async function customerPaid({ biz, from, bookingId, out }) {
    const b = getBooking(db, bookingId);
    if (!b || b.wa !== from || b.biz !== biz.id) return;
    const cur = biz.currency ?? "$";
    const what = `${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}`;
    if (b.status === "booked") return out(wa.text(from, "Your payment is already confirmed. You're all booked! 🙌"));
    if (b.proof_at) return out(wa.text(from, `Thanks, we've got it. ${biz.name} is checking the payment and will confirm shortly.`));
    if (b.status === "pending" && b.hold_until <= now()) {
      // Hold ran out but the expiry job hasn't caught it yet; the slot may already be
      // someone else's, so treat it like an expired hold.
      db.prepare("UPDATE bookings SET status = 'expired' WHERE id = ?").run(b.id);
      b.status = "expired";
    }
    if (b.status === "pending" || b.status === "expired") {
      db.prepare("UPDATE bookings SET proof_at = ? WHERE id = ?").run(now(), b.id);
      const late = b.status === "expired";
      await out(
        wa.text(
          from,
          late
            ? `Thanks! Your hold had already expired, so ${biz.name} will check the payment and contact you to sort out a time.`
            : `Thanks! 🙏 ${biz.name} will confirm your booking as soon as the payment has been checked.`
        )
      );
      return notifyOwner(
        biz,
        `💰 Payment reported${late ? " (after the hold expired)" : ""}: ${b.name || "Customer"} (+${b.wa}) says they paid ${cur}${b.deposit} for #${b.id}, ${what} (ref ${refFor(b)}).\nCheck your account, then reply PAID ${b.id} or REJECT ${b.id}.`
      );
    }
  }

  // Release holds whose time ran out without a reported payment. Run every minute.
  async function expireHolds() {
    for (const b of expiredHolds(db, now())) {
      const r = db.prepare("UPDATE bookings SET status = 'expired' WHERE id = ? AND status = 'pending' AND proof_at IS NULL").run(b.id);
      if (r.changes !== 1) continue;
      const biz = businesses.list.find((x) => x.id === b.biz);
      if (!biz) continue;
      await send(
        currentPnid(biz),
        wa.buttons(b.wa, {
          body: `⌛ Your held slot (${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}) was released because the deposit didn't come through in time.\n\nAlready paid? Tap *I've paid* and ${biz.name} will sort it out.`,
          buttons: [
            { id: `paid:${b.id}`, title: "I've paid" },
            { id: "book", title: "Book again" },
          ],
        })
      );
    }
  }

  function showMine({ biz, from, out }) {
    const today = localNow(now()).date;
    const mine = upcomingFor(db, biz.id, from, today, now()).filter((b) => minutesUntil(b.date, b.start_min, now()) > 0);
    if (!mine.length) {
      return out(
        wa.buttons(from, {
          body: `You have nothing upcoming at ${biz.name}.`,
          buttons: biz.services?.length ? [{ id: "book", title: "Book appointment" }] : [{ id: "order", title: "Place an order" }],
        })
      );
    }
    return out(
      wa.list(from, {
        body: `Your upcoming ${biz.services?.length ? "bookings" : "orders"} at ${biz.name}. Tap one to cancel it.`,
        button: "My bookings",
        sectionTitle: "Upcoming",
        rows: mine.map((b) => ({
          id: `cx:${b.id}`,
          title: b.kind === "order" ? `${dayLabel(b.date)} pickup` : `${dayLabel(b.date)} ${fmtMin(b.start_min)}`,
          description: b.status === "pending" ? `${b.service_name} · deposit pending` : b.service_name,
        })),
      })
    );
  }

  function askCancel({ biz, from, bookingId, out }) {
    const b = getBooking(db, bookingId);
    if (!b || b.wa !== from || b.biz !== biz.id || !["booked", "pending"].includes(b.status)) return showMine({ biz, from, out });
    return out(
      wa.buttons(from, {
        body: `Cancel this ${b.kind === "order" ? "order" : "booking"}?\n\n${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}`,
        buttons: [
          { id: `cxyes:${b.id}`, title: "Yes, cancel it" },
          { id: "keep", title: "Keep it" },
        ],
      })
    );
  }

  async function cancel({ biz, from, bookingId, out }) {
    const b = getBooking(db, bookingId);
    if (!b || b.wa !== from || b.biz !== biz.id) return showMine({ biz, from, out });
    if (!["booked", "pending"].includes(b.status)) return out(wa.text(from, "That booking is already cancelled."));
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
    await out(
      wa.buttons(from, {
        body: `Cancelled: ${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}.`,
        buttons: [{ id: "book", title: "Book another time" }],
      })
    );
    return notifyOwner(biz, `❌ Cancelled: ${b.name || "Customer"} (+${b.wa})\n${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}`);
  }

  // ---- owner commands (only from biz.owner_wa) ----
  async function ownerCommand({ biz, from, textBody, out }) {
    const t = textBody.trim().toLowerCase();
    if (t === "owner" || t === "owner help" || t === "help") {
      await out(
        wa.text(
          from,
          "Owner commands:\n• TODAY / TOMORROW / SAT / 2026-10-24: list bookings and the baking list\n• CLOSE TOMORROW (or a date): stop bookings that day\n• OPEN TOMORROW (or a date): reopen it\n• PAID 12: deposit for booking #12 received, so confirm it\n• REJECT 12: no deposit found, so cancel it"
        )
      );
      return true;
    }
    const pm = /^(paid|reject)\s+#?b?(\d+)$/.exec(t);
    if (pm) {
      await settleDeposit({ biz, from, bookingId: Number(pm[2]), ok: pm[1] === "paid", out });
      return true;
    }
    const m = /^(close|open)\s+(.+)$/.exec(t);
    if (m) {
      const date = parseDateWord(m[2], now());
      if (!date) return false;
      setClosed(db, biz.id, date, m[1] === "close");
      const existing = bookingsOn(db, biz.id, date, now()).length;
      await out(
        wa.text(
          from,
          m[1] === "close"
            ? `Closed ${dayLabel(date)} for new bookings.${existing ? ` Note: ${existing} existing booking(s) on that day are still on. Message those customers yourself.` : ""}`
            : `${dayLabel(date)} is open for bookings again.`
        )
      );
      return true;
    }
    const date = parseDateWord(t, now());
    if (date && t.split(/\s+/).length === 1) {
      if (biz.products?.length) await out(wa.text(from, orders.bakingList(biz, date)));
      if (!biz.services?.length) return true;
      const rows = bookingsOn(db, biz.id, date, now(), "booking");
      const flag = (b) => (b.status === "pending" ? (b.proof_at ? `  💰 says paid, reply PAID ${b.id}` : "  ⏳ deposit pending") : "");
      const lines = rows.map((b) => `• #${b.id} ${fmtMin(b.start_min)}–${fmtMin(b.end_min)}  ${b.service_name}, ${b.name || "Customer"} (+${b.wa})${flag(b)}`);
      await out(wa.text(from, rows.length ? `📅 ${dayLabel(date)}: ${rows.length} booking(s)\n${lines.join("\n")}` : `📅 ${dayLabel(date)}: no bookings.`));
      return true;
    }
    return false;
  }

  async function settleDeposit({ biz, from, bookingId, ok, out }) {
    const b = getBooking(db, bookingId);
    if (!b || b.biz !== biz.id) return out(wa.text(from, `No booking #${bookingId} found.`));
    if (b.status === "booked") return out(wa.text(from, `#${b.id} is already confirmed.`));
    if (b.status === "cancelled") return out(wa.text(from, `#${b.id} was cancelled.`));
    const what = `${b.service_name}, ${dayLabel(b.date)} at ${fmtMin(b.start_min)}`;
    if (!ok) {
      db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
      await send(
        currentPnid(biz),
        wa.text(b.wa, `We couldn't find your deposit for ${what} (ref ${refFor(b)}), so the booking wasn't confirmed. Please contact ${biz.name}, or type BOOK to choose another time.`)
      );
      return out(wa.text(from, `Rejected #${b.id}. The customer has been told.`));
    }
    // An expired hold may have lost its slot to someone else in the meantime.
    if (b.status === "expired") {
      const clash = bookingsOn(db, biz.id, b.date, now()).some((x) => x.id !== b.id && x.start_min < b.end_min && b.start_min < x.end_min);
      if (clash) return out(wa.text(from, `#${b.id}'s slot has been taken by someone else since the hold expired. Contact the customer (+${b.wa}) to pick a new time.`));
    }
    db.prepare("UPDATE bookings SET status = 'booked', paid_at = ? WHERE id = ?").run(now(), b.id);
    await send(
      currentPnid(biz),
      wa.text(
        b.wa,
        `✅ Deposit received. You're booked!\n\n🗓 ${dayLabel(b.date)} at ${fmtMin(b.start_min)}\n✨ ${b.service_name}\n🏠 ${biz.name}${biz.address ? `\n📍 ${biz.address}` : ""}\n\nNeed to change it? Type MY BOOKINGS.`
      )
    );
    return out(wa.text(from, `Confirmed #${b.id} (${what}). The customer has been told.`));
  }

  async function notifyOwner(biz, body) {
    if (!biz.owner_wa) return;
    // Free-form messages only reach the owner inside WhatsApp's 24-hour window
    // (the owner messaged this number in the last 24h). Failures are logged, not fatal.
    const r = await send(currentPnid(biz), wa.text(String(biz.owner_wa).replace(/\D/g, ""), body));
    if (r && r.ok === false) log.warn(`[bot] owner notify failed for ${biz.id} (likely outside the 24h window)`);
  }

  const currentPnid = (biz) => lastPnid.get(biz.id) ?? biz.phone_number_id;

  const orders = createOrders({ db, send, now, notifyOwner, currentPnid, log });

  return { handleWebhook, expireHolds };
}

function isOwner(biz, from) {
  return Boolean(biz.owner_wa) && String(biz.owner_wa).replace(/\D/g, "") === from;
}

function summary(biz, svc, date, start) {
  const cur = biz.currency ?? "$";
  return [
    `🗓 ${dayLabel(date)} at ${fmtMin(start)}`,
    `✨ ${svc.name} (${svc.mins} min${svc.price != null ? `, ${cur}${svc.price}` : ""})`,
    `🏠 ${biz.name}`,
  ].join("\n");
}
