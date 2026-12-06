// Pre-orders for businesses that make goods (bakers, caterers): pick a product and
// its options, add a note and an optional reference photo, then a pickup day and
// window. Days are offered only when there is enough notice and capacity left, so
// the business can't be booked beyond what it can make. Payment is on collection.
//
// Unlike service bookings, this flow keeps a short session (db `sessions`) because
// the note and photo arrive as free text / images rather than taps.

import { clearSession, getSession, isClosed, setSession, unitsOn } from "./db.js";
import { hoursFor } from "./slots.js";
import { addDays, dayLabel, fmtMin, localNow, parseHHMM } from "./time.js";
import * as wa from "./wa.js";

const MAX_ACTIVE_ORDERS = 5;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function createOrders({ db, send, now, notifyOwner, currentPnid, log }) {
  const cur = (biz) => biz.currency ?? "$";
  const productOf = (biz, id) => (biz.products ?? []).find((p) => p.id === id);
  const capacityFor = (biz, date) => {
    const c = biz.capacity_per_day;
    if (c == null) return Infinity;
    if (typeof c === "number") return c;
    const day = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(`${date}T00:00:00Z`).getUTCDay()];
    return c[day] ?? c.default ?? Infinity;
  };
  const windows = (biz) =>
    (biz.pickup_windows ?? [{ id: "day", start: "09:00", end: "17:00" }]).map((w) => ({ ...w, startMin: parseHHMM(w.start), endMin: parseHHMM(w.end) }));
  const windowLabel = (w) => `${w.start}–${w.end}`;

  function priceOf(product, chosen) {
    // A chosen option with its own price (e.g. size "2kg: P450") sets the price;
    // otherwise the product's base price applies.
    const priced = chosen.filter((c) => c.price != null);
    return priced.length ? priced.reduce((sum, c) => sum + c.price, 0) : product.price ?? null;
  }

  // Days the product can be picked up, with units left: [{ date, left }].
  function pickupDays(biz, product) {
    const today = localNow(now()).date;
    const lead = product.lead_days ?? biz.lead_days ?? 1;
    const units = product.units ?? 1;
    const out = [];
    for (let i = lead; i < lead + (biz.days_ahead ?? 14) && out.length < 10; i++) {
      const date = addDays(today, i);
      if (!hoursFor(biz, date) || isClosed(db, biz.id, date)) continue;
      const left = capacityFor(biz, date) - unitsOn(db, biz.id, date, now());
      if (left >= units && freeWindows(biz, date, units).length) out.push({ date, left });
    }
    return out;
  }

  function freeWindows(biz, date, units) {
    return windows(biz).filter((w) => w.capacity == null || w.capacity - unitsOn(db, biz.id, date, now(), w.startMin) >= units);
  }

  // ---- steps ----
  function start({ biz, from, out }) {
    clearSession(db, biz.id, from);
    const products = biz.products ?? [];
    return out(
      wa.list(from, {
        header: biz.name,
        body: "What would you like to order?",
        button: "Choose item",
        sectionTitle: "Menu",
        rows: products.map((p) => ({
          id: `op:${p.id}`,
          title: p.name,
          description: [p.price != null ? `from ${cur(biz)}${p.price}` : null, plural(p.lead_days ?? biz.lead_days ?? 1, "day") + " notice", p.note_hint]
            .filter(Boolean)
            .join(" · "),
        })),
      })
    );
  }

  async function next({ biz, from, s, out }) {
    const product = productOf(biz, s.product);
    if (!product) return start({ biz, from, out });
    const opts = product.options ?? [];
    const pending = opts.find((o) => !(o.id in s.opts));
    if (pending) {
      setSession(db, biz.id, from, { ...s, awaiting: null }, now());
      return out(
        wa.list(from, {
          body: `${product.name}: choose ${pending.label.toLowerCase()}`,
          button: `Choose ${pending.label.toLowerCase()}`.slice(0, 20),
          sectionTitle: pending.label,
          rows: pending.choices.map((c) => ({
            id: `oo:${pending.id}:${c.id}`,
            title: c.title,
            description: c.price != null ? `${cur(biz)}${c.price}` : c.description,
          })),
        })
      );
    }
    if (product.note && s.note === undefined) {
      setSession(db, biz.id, from, { ...s, awaiting: "note" }, now());
      return out(wa.text(from, `✍️ ${product.note}\n\n(Type it, or type NONE.)`));
    }
    if (product.photo && s.photo === undefined) {
      setSession(db, biz.id, from, { ...s, awaiting: "photo" }, now());
      return out(
        wa.buttons(from, {
          body: "📷 Got a picture of the design you'd like? Send it now, or tap Skip.",
          buttons: [{ id: "osk", title: "Skip" }],
        })
      );
    }
    if (!s.date) {
      setSession(db, biz.id, from, { ...s, awaiting: null }, now());
      const days = pickupDays(biz, product);
      if (!days.length) {
        clearSession(db, biz.id, from);
        return out(wa.text(from, `Sorry, ${biz.name} is fully booked for the next ${biz.days_ahead ?? 14} days.${biz.phone ? ` Please call ${biz.phone}.` : ""}`));
      }
      const lead = product.lead_days ?? biz.lead_days ?? 1;
      return out(
        wa.list(from, {
          body: `When would you like to collect it? (${product.name} needs ${lead} day${lead === 1 ? "" : "s"} notice.)`,
          button: "Choose day",
          sectionTitle: "Pickup days",
          rows: days.map((d) => ({
            id: `od:${d.date}`,
            title: dayLabel(d.date),
            description: Number.isFinite(d.left) && d.left <= 3 ? `Only ${d.left} spot${d.left === 1 ? "" : "s"} left` : "Available",
          })),
        })
      );
    }
    if (s.window == null) {
      const ws = freeWindows(biz, s.date, product.units ?? 1);
      if (!ws.length) {
        setSession(db, biz.id, from, { ...s, date: null }, now());
        await out(wa.text(from, `Sorry, ${dayLabel(s.date)} just filled up.`));
        return next({ biz, from, s: { ...s, date: null }, out });
      }
      return out(
        wa.list(from, {
          body: `Pickup on ${dayLabel(s.date)}. Which time suits you?`,
          button: "Choose time",
          sectionTitle: "Pickup times",
          rows: ws.map((w) => ({ id: `ow:${w.startMin}`, title: windowLabel(w), description: w.label })),
        })
      );
    }
    return out(
      wa.buttons(from, {
        body: `Please confirm your order:\n\n${orderSummary(biz, product, s)}`,
        buttons: [
          { id: "oc", title: "Confirm order" },
          { id: "ochg", title: "Change day" },
          { id: "stop", title: "Cancel" },
        ],
      })
    );
  }

  function chosenList(product, s) {
    return (product.options ?? []).map((o) => {
      const c = o.choices.find((x) => x.id === s.opts[o.id]);
      return { label: o.label, title: c?.title ?? "?", price: c?.price };
    });
  }

  function orderSummary(biz, product, s) {
    const chosen = chosenList(product, s);
    const price = priceOf(product, chosen);
    const w = windows(biz).find((x) => x.startMin === s.window);
    return [
      `🧁 ${product.name}`,
      ...chosen.map((c) => `   ${c.label}: ${c.title}`),
      s.note ? `   ✍️ "${s.note}"` : null,
      s.photo ? "   📷 Reference photo attached" : null,
      `🗓 Pickup ${dayLabel(s.date)}, ${w ? windowLabel(w) : fmtMin(s.window)}`,
      price != null ? `💵 ${cur(biz)}${price}, pay on collection` : null,
      `🏠 ${biz.name}`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  async function confirm({ biz, from, name, s, out }) {
    const product = productOf(biz, s?.product);
    if (!product || !s.date || s.window == null) return start({ biz, from, out });
    const active = db
      .prepare("SELECT COUNT(*) n FROM bookings WHERE biz = ? AND wa = ? AND kind = 'order' AND status = 'booked' AND date >= ?")
      .get(biz.id, from, localNow(now()).date).n;
    if (active >= MAX_ACTIVE_ORDERS) {
      return out(wa.text(from, `You already have ${MAX_ACTIVE_ORDERS} upcoming orders. Type MY ORDERS to see or cancel one first.`));
    }
    const units = product.units ?? 1;
    const w = windows(biz).find((x) => x.startMin === s.window);
    const chosen = chosenList(product, s);
    let id = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const dayLeft = capacityFor(biz, s.date) - unitsOn(db, biz.id, s.date, now());
      const winOk = !w || w.capacity == null || w.capacity - unitsOn(db, biz.id, s.date, now(), w.startMin) >= units;
      if (dayLeft >= units && winOk && hoursFor(biz, s.date) && !isClosed(db, biz.id, s.date)) {
        const details = { options: chosen.map((c) => [c.label, c.title]), note: s.note || null, photo: s.photo || null, price: priceOf(product, chosen) };
        id = Number(
          db
            .prepare(
              `INSERT INTO bookings (biz, wa, name, service_id, service_name, date, start_min, end_min, created, status, kind, details, units)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', 'order', ?, ?)`
            )
            .run(biz.id, from, name ?? null, product.id, product.name, s.date, s.window, w ? w.endMin : s.window + 60, now(), JSON.stringify(details), units)
            .lastInsertRowid
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    if (!id) {
      await out(wa.text(from, `Sorry, ${dayLabel(s.date)} just filled up. Let's pick another day.`));
      return next({ biz, from, s: { ...s, date: null, window: null }, out });
    }
    clearSession(db, biz.id, from);
    await out(wa.text(from, `✅ Order placed! (#${id})\n\n${orderSummary(biz, product, s)}${biz.address ? `\n📍 ${biz.address}` : ""}\n\nNeed to change it? Type MY ORDERS.`));
    await notifyOwner(biz, `🆕 New order #${id}: ${name || "Customer"} (+${from})\n${orderSummary(biz, product, s)}`);
    if (s.photo && biz.owner_wa && send.forwardImage) {
      await send.forwardImage(currentPnid(biz), s.photo, String(biz.owner_wa).replace(/\D/g, ""), `Reference photo for order #${id}`);
    }
  }

  // ---- inputs ----
  async function onChoice({ biz, from, name, id, out }) {
    const [kind, a, b] = id.split(":");
    const s = getSession(db, biz.id, from, now());
    if (kind === "op") {
      const product = productOf(biz, a);
      if (!product) return start({ biz, from, out });
      const fresh = { flow: "order", product: product.id, opts: {} };
      setSession(db, biz.id, from, fresh, now());
      return next({ biz, from, s: fresh, out });
    }
    if (!s || s.flow !== "order") {
      await out(wa.text(from, "That order timed out. Let's start again."));
      return start({ biz, from, out });
    }
    switch (kind) {
      case "oo": {
        const product = productOf(biz, s.product);
        const opt = product?.options?.find((o) => o.id === a);
        if (!opt || !opt.choices.some((c) => c.id === b)) return next({ biz, from, s, out });
        const ns = { ...s, opts: { ...s.opts, [a]: b } };
        setSession(db, biz.id, from, ns, now());
        return next({ biz, from, s: ns, out });
      }
      case "osk": {
        const ns = { ...s, photo: null, awaiting: null };
        setSession(db, biz.id, from, ns, now());
        return next({ biz, from, s: ns, out });
      }
      case "od": {
        const ns = { ...s, date: a, window: null };
        setSession(db, biz.id, from, ns, now());
        return next({ biz, from, s: ns, out });
      }
      case "ow": {
        const ns = { ...s, window: Number(a) };
        setSession(db, biz.id, from, ns, now());
        return next({ biz, from, s: ns, out });
      }
      case "ochg": {
        const ns = { ...s, date: null, window: null };
        setSession(db, biz.id, from, ns, now());
        return next({ biz, from, s: ns, out });
      }
      case "oc":
        return confirm({ biz, from, name, s, out });
    }
  }

  // Free text or a photo while the order flow is waiting for one. Returns true if consumed.
  async function onInput({ biz, from, msg, out }) {
    const s = getSession(db, biz.id, from, now());
    if (!s || s.flow !== "order" || !s.awaiting) return false;
    if (s.awaiting === "note" && msg.type === "text") {
      const t = (msg.text?.body ?? "").trim().slice(0, 300);
      const ns = { ...s, note: /^none$/i.test(t) ? "" : t, awaiting: null };
      setSession(db, biz.id, from, ns, now());
      await next({ biz, from, s: ns, out });
      return true;
    }
    if (s.awaiting === "photo" && msg.type === "image") {
      const ns = { ...s, photo: msg.image?.id ?? null, awaiting: null };
      setSession(db, biz.id, from, ns, now());
      await out(wa.text(from, "📷 Got it, thanks!"));
      await next({ biz, from, s: ns, out });
      return true;
    }
    return false;
  }

  // Owner's list for a day: totals per product/options, then each order by window.
  function bakingList(biz, date) {
    const rows = db
      .prepare("SELECT * FROM bookings WHERE biz = ? AND date = ? AND kind = 'order' AND status = 'booked' ORDER BY start_min, id")
      .all(biz.id, date);
    if (!rows.length) return `🧁 ${dayLabel(date)}: no orders.`;
    const totals = new Map();
    for (const r of rows) {
      const d = JSON.parse(r.details || "{}");
      const key = [r.service_name, ...(d.options ?? []).map(([, v]) => v)].join(", ");
      totals.set(key, (totals.get(key) ?? 0) + 1);
    }
    const lines = [`🧁 Baking list, ${dayLabel(date)}: ${rows.length} order(s)`, "", "*Totals*"];
    for (const [k, n] of totals) lines.push(`• ${n}× ${k}`);
    let lastWin = null;
    for (const r of rows) {
      if (r.start_min !== lastWin) {
        lines.push("", `*Pickup ${fmtMin(r.start_min)}–${fmtMin(r.end_min)}*`);
        lastWin = r.start_min;
      }
      const d = JSON.parse(r.details || "{}");
      const opts = (d.options ?? []).map(([, v]) => v).join(", ");
      lines.push(
        `• #${r.id} ${r.service_name}${opts ? ` (${opts})` : ""}${d.note ? ` ✍️ "${d.note}"` : ""}${d.photo ? " 📷" : ""}: ${r.name || "Customer"} (+${r.wa})`
      );
    }
    return lines.join("\n");
  }

  return { start, onChoice, onInput, bakingList, isOrderChoice: (id) => /^(op|oo|osk|od|ow|ochg|oc)(:|$)/.test(id) };
}

export function validateProducts(biz) {
  if (!biz.products) return;
  const where = `business "${biz.id}"`;
  if (!Array.isArray(biz.products) || !biz.products.length || biz.products.length > 10) throw new Error(`${where}: products must hold 1–10 items`);
  for (const p of biz.products) {
    if (!p.id || !p.name || /:/.test(p.id)) throw new Error(`${where}: each product needs an id (no ":") and a name`);
    for (const o of p.options ?? []) {
      if (!o.id || !o.label || !Array.isArray(o.choices) || !o.choices.length || o.choices.length > 10) throw new Error(`${where}: option "${o.id}" needs a label and 1–10 choices`);
      if (o.choices.some((c) => !c.id || !c.title || /:/.test(c.id))) throw new Error(`${where}: option "${o.id}" has a choice without id/title`);
    }
  }
  for (const w of biz.pickup_windows ?? []) {
    if (parseHHMM(w.start) >= parseHHMM(w.end)) throw new Error(`${where}: bad pickup window ${w.start}-${w.end}`);
  }
}
