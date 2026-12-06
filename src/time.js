// Local time helpers. The business timezone is a fixed UTC offset (TZ_OFFSET_MIN, default UTC+2),
// which is exact for zones without daylight saving and avoids pulling in a timezone library.

export const TZ_OFFSET_MIN = Number(process.env.TZ_OFFSET_MIN ?? 120);

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Shift an instant so its UTC fields read as local wall-clock time.
const shifted = (ms) => new Date(ms + TZ_OFFSET_MIN * 60_000);

export function localNow(nowMs = Date.now()) {
  const d = shifted(nowMs);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function weekdayKey(date) {
  return DAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

export function dayLabel(date) {
  const d = new Date(`${date}T00:00:00Z`);
  return `${DAY_NAMES[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s).trim());
  if (!m) throw new Error(`Bad time "${s}", expected HH:MM`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function fmtMin(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

// Minutes from now until a local date+minute.
export function minutesUntil(date, min, nowMs = Date.now()) {
  const startUtcMs = Date.parse(`${date}T00:00:00Z`) + (min - TZ_OFFSET_MIN) * 60_000;
  return Math.round((startUtcMs - nowMs) / 60_000);
}

// Accepts "2026-10-24", "today", "tomorrow", or a weekday name ("sat", "saturday").
export function parseDateWord(word, nowMs = Date.now()) {
  const w = String(word || "").trim().toLowerCase();
  const today = localNow(nowMs).date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w;
  if (w === "today") return today;
  if (w === "tomorrow" || w === "tmrw") return addDays(today, 1);
  const idx = DAYS.findIndex((d) => w.startsWith(d));
  if (idx >= 0) {
    for (let i = 0; i < 7; i++) if (weekdayKey(addDays(today, i)) === DAYS[idx]) return addDays(today, i);
  }
  return null;
}
