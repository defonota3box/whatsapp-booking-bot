import { DatabaseSync } from "node:sqlite";

export function openDb(path = process.env.DB_PATH || "booking.db") {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS processed (
      msg_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customers (
      biz TEXT NOT NULL,
      wa TEXT NOT NULL,
      name TEXT,
      last_inbound INTEGER NOT NULL,
      PRIMARY KEY (biz, wa)
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      biz TEXT NOT NULL,
      wa TEXT NOT NULL,
      name TEXT,
      service_id TEXT NOT NULL,
      service_name TEXT NOT NULL,
      date TEXT NOT NULL,
      start_min INTEGER NOT NULL,
      end_min INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'booked',
      created INTEGER NOT NULL,
      reminded INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS bookings_day ON bookings (biz, date, status);
    CREATE INDEX IF NOT EXISTS bookings_wa ON bookings (biz, wa, status);
    CREATE TABLE IF NOT EXISTS sessions (
      biz TEXT NOT NULL,
      wa TEXT NOT NULL,
      state TEXT NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY (biz, wa)
    );
    CREATE TABLE IF NOT EXISTS closures (
      biz TEXT NOT NULL,
      date TEXT NOT NULL,
      PRIMARY KEY (biz, date)
    );
  `);
  migrate(db);
  return db;
}

// Columns added after the first release. ADD COLUMN is safe on existing data.
function migrate(db) {
  const have = new Set(db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name));
  const add = [
    ["deposit", "INTEGER"], // amount due before the booking is confirmed (null = no deposit)
    ["hold_until", "INTEGER"], // pending bookings release their slot after this (ms)
    ["proof_at", "INTEGER"], // when the customer said they paid
    ["paid_at", "INTEGER"], // when the owner confirmed the payment
    ["kind", "TEXT NOT NULL DEFAULT 'booking'"], // 'booking' (service slot) or 'order' (product pickup)
    ["details", "TEXT"], // orders: JSON { options: [[label, choice]], note, photo, price }
    ["units", "INTEGER NOT NULL DEFAULT 1"], // orders: daily capacity used
  ];
  for (const [col, type] of add) if (!have.has(col)) db.exec(`ALTER TABLE bookings ADD COLUMN ${col} ${type}`);
}

// A booking occupies its slot if it's confirmed, or pending and either still inside
// its hold window or waiting on the owner to check a payment the customer reported.
const OCCUPIES = "(status = 'booked' OR (status = 'pending' AND (proof_at IS NOT NULL OR hold_until > ?)))";

// Returns true the first time a message id is seen. Meta retries webhook
// deliveries, so every inbound message goes through this before any side effect.
export function markProcessed(db, msgId, now = Date.now()) {
  const r = db.prepare("INSERT OR IGNORE INTO processed (msg_id, at) VALUES (?, ?)").run(msgId, now);
  return r.changes === 1;
}

export function pruneProcessed(db, olderThanMs, now = Date.now()) {
  db.prepare("DELETE FROM processed WHERE at < ?").run(now - olderThanMs);
}

export function touchCustomer(db, biz, wa, name, now = Date.now()) {
  db.prepare(`
    INSERT INTO customers (biz, wa, name, last_inbound) VALUES (?, ?, ?, ?)
    ON CONFLICT (biz, wa) DO UPDATE SET name = COALESCE(excluded.name, customers.name), last_inbound = excluded.last_inbound
  `).run(biz, wa, name ?? null, now);
}

export function lastInbound(db, biz, wa) {
  return db.prepare("SELECT last_inbound FROM customers WHERE biz = ? AND wa = ?").get(biz, wa)?.last_inbound ?? 0;
}

export function bookingsOn(db, biz, date, now = Date.now(), kind = null) {
  const k = kind ? " AND kind = ?" : "";
  return db.prepare(`SELECT * FROM bookings WHERE biz = ? AND date = ? AND ${OCCUPIES}${k} ORDER BY start_min`).all(biz, date, now, ...(kind ? [kind] : []));
}

export function upcomingFor(db, biz, wa, today, now = Date.now()) {
  return db.prepare(
    `SELECT * FROM bookings WHERE biz = ? AND wa = ? AND ${OCCUPIES} AND date >= ? ORDER BY date, start_min`
  ).all(biz, wa, now, today);
}

// Pending bookings whose hold ran out without the customer reporting a payment.
export function expiredHolds(db, now = Date.now()) {
  return db.prepare("SELECT * FROM bookings WHERE status = 'pending' AND proof_at IS NULL AND hold_until <= ?").all(now);
}

export function getBooking(db, id) {
  return db.prepare("SELECT * FROM bookings WHERE id = ?").get(id);
}

export function isClosed(db, biz, date) {
  return Boolean(db.prepare("SELECT 1 FROM closures WHERE biz = ? AND date = ?").get(biz, date));
}

export function setClosed(db, biz, date, closed) {
  if (closed) db.prepare("INSERT OR IGNORE INTO closures (biz, date) VALUES (?, ?)").run(biz, date);
  else db.prepare("DELETE FROM closures WHERE biz = ? AND date = ?").run(biz, date);
}

// Short-lived conversation state, only for steps that need free text or a photo
// (the order flow). Expires after 30 minutes of silence.
const SESSION_TTL = 30 * 60_000;

export function getSession(db, biz, wa, now = Date.now()) {
  const row = db.prepare("SELECT state, updated FROM sessions WHERE biz = ? AND wa = ?").get(biz, wa);
  if (!row || now - row.updated > SESSION_TTL) return null;
  return JSON.parse(row.state);
}

export function setSession(db, biz, wa, state, now = Date.now()) {
  db.prepare(
    "INSERT INTO sessions (biz, wa, state, updated) VALUES (?, ?, ?, ?) ON CONFLICT (biz, wa) DO UPDATE SET state = excluded.state, updated = excluded.updated"
  ).run(biz, wa, JSON.stringify(state), now);
}

export function clearSession(db, biz, wa) {
  db.prepare("DELETE FROM sessions WHERE biz = ? AND wa = ?").run(biz, wa);
}

// Units already taken on a date by active orders (optionally within one pickup window).
export function unitsOn(db, biz, date, now = Date.now(), startMin = null) {
  const extra = startMin == null ? "" : " AND start_min = ?";
  const args = [biz, date, now, ...(startMin == null ? [] : [startMin])];
  return db.prepare(`SELECT COALESCE(SUM(units), 0) n FROM bookings WHERE kind = 'order' AND biz = ? AND date = ? AND ${OCCUPIES}${extra}`).get(...args).n;
}
