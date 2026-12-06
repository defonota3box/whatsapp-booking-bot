# WhatsApp Booking Bot

A WhatsApp bot that lets small service businesses (salons, nail bars, spas, mechanics) take **appointment bookings**, and made-to-order businesses (bakers, caterers) take **pre-orders**, entirely inside WhatsApp using native list and button messages.

Customers type **BOOK**, tap a service, a day and a time, and confirm. The bot re-checks the slot inside a database transaction, confirms the booking, alerts the owner, and sends a reminder the day before.

> **Status: early-stage demo.** This is a personal project / proof of concept, not a hardened production product. It runs fully offline in a terminal simulator, so you can try it without a Meta account.

- **Zero npm dependencies.** Node.js ≥ 22.5 only (`node:sqlite`, `node:http`, `fetch`, `node:test`).
- **38 tests**, plus a terminal chat simulator.
- Works against the official **WhatsApp Cloud API** (Meta Graph API) when you add credentials; otherwise it runs in dry-run mode.

## Quick start (no WhatsApp needed)

```sh
git clone <this repo> && cd whatsapp-booking-bot
npm test        # 38 tests
npm run sim     # chat with the bot in your terminal
```

In the simulator, type messages as the customer, pick list rows / buttons by typing their number, and prefix a line with `owner:` to act as the business owner:

```
you> hi
[bot → you] Hello! Welcome to Demo Salon & Bakery. What would you like to do?
   1. Book appointment
   2. Place an order
   3. My bookings/orders
you> 1
[bot → you] *Demo Salon & Bakery*
Which service would you like to book?
   1. Silk press  (90 min · $250)
   ...
you> owner: tomorrow
[bot → owner] 📅 Mon 7 Dec: no bookings.
```

## How it works

| Customer types / taps | Bot does |
|---|---|
| `hi`, `hello`, `menu` | Menu: **Book appointment** / **Place an order** / **My bookings** |
| `book` | List of services (name, minutes, price) |
| a service | Next open days (up to 10) with free-slot counts |
| a day | Start times (9 per page + "Later times →") |
| a time | Confirm / Change time / Cancel |
| Confirm | Re-checks the slot inside a write transaction, books it, confirms, alerts the owner |
| `my bookings` / `cancel` | Upcoming bookings; tap one to cancel |
| anything else | Nothing. The owner answers personally |

The owner (the `OWNER_WA` number) can type: `today`, `tomorrow`, `sat`, `2026-10-24` (list bookings), `close tomorrow` / `open tomorrow`, `owner help`.

Design notes:

- **Stateless taps.** Every list row and button id carries its own service/day/time, so old messages still work and no per-user session is needed for the booking flow.
- **Idempotent webhooks.** Inbound messages are de-duplicated by WhatsApp message id (Meta retries webhooks).
- **No double booking.** Availability is re-checked inside a SQLite write transaction at confirm time, respecting per-business `capacity` (chairs/bays).
- **Signed webhooks.** `POST /webhook` verifies Meta's `X-Hub-Signature-256` HMAC against the app secret before doing anything.

### Pre-orders (made-to-order goods)

Give a business `products` (with or without `services`). Customers type **ORDER**:
product → options (size, flavour…) → typed note (e.g. the message on a cake, or NONE) → optional reference photo → pickup day → pickup window → confirm. Price shown, pay on collection.

- Only days with enough notice (`lead_days`, per product or business) **and** spare capacity are offered: `capacity_per_day` (number, or `{ "default": 6, "sat": 10 }`) and a product's `units` (a large custom cake can count as 3). `pickup_windows` can each have a `capacity` too.
- Capacity is re-checked inside a write transaction on confirm.
- The owner receives each order (and the reference photo), and `tomorrow` / `sat` gives a production list: totals per product and option, then each order by pickup window with notes.
- Customers get a pickup reminder the day before and can view or cancel with MY ORDERS.
- Only the note and photo steps keep a short (30-minute) session; everything else is tap-driven.

### Deposits (optional, off in the demo config)

```json
"payments": { "mode": "deposit", "deposit": 50, "hold_minutes": 120,
  "instructions": "Bank transfer to <your account>. Use reference {ref} for {amount}." }
```
(`deposit_percent: 20` instead of `deposit` takes 20% of the service price.)

1. Confirm → the booking is **pending** and the slot is held for `hold_minutes`. The customer gets the payment instructions and a reference (`B12`).
2. Customer taps **I've paid** or sends a screenshot → the owner is asked to reply `PAID 12` or `REJECT 12`.
3. Unpaid holds expire and release the slot (checked every minute).

The bot only tracks status. Money goes directly to the business; no card or account data is stored.

## Architecture

```
WhatsApp user ──► Meta Cloud API ──► POST /webhook (src/server.js)
                                        │  verify HMAC, ack 200, dedupe by message id
                                        ▼
                                   src/bot.js  ── routes text / list_reply / button_reply
                                    │   │   │
                     src/slots.js ◄─┘   │   └─► src/orders.js   (pre-order flow, capacity)
                     (free slots)       │       src/payments.js (optional deposit holds)
                                        ▼
                                   src/db.js  (node:sqlite: bookings, orders, processed ids)
                                        │
                                        ▼
                                   src/wa.js  ──► Graph API /messages (or dry-run recorder)
                     src/reminders.js ── day-before reminders on a timer
```

| File | Role |
|---|---|
| `src/server.js` | HTTP server: webhook verification (GET), signed webhook intake (POST), `/health` |
| `src/bot.js` | Conversation router and booking flow, owner commands |
| `src/slots.js` | Free-slot calculation from opening hours, service length, capacity and existing bookings |
| `src/orders.js` | Pre-order flow, lead times, daily / window capacity, production list |
| `src/payments.js` | Optional manual deposit holds |
| `src/reminders.js` | Day-before reminders (free-form inside the 24h window, or an approved template) |
| `src/db.js` | SQLite schema and queries (`node:sqlite`) |
| `src/wa.js` | WhatsApp Cloud API sender (text, lists, buttons, templates) + dry-run sender |
| `src/time.js` | Fixed-offset local time helpers (no timezone library) |
| `businesses.json` | Demo business config (`Demo Salon & Bakery`) |

## Configure a business

`businesses.json` is an array. `phone_number_id: "*"` catches any number (handy for a test number). Keys: `id`, `name`, `phone_number_id`, `owner_wa`, `address`, `currency`, `capacity` (chairs), `slot_step` (min), `lead_minutes`, `days_ahead`, `hours` (`mon`…`sun`: `["08:00","17:00"]` or `null`), `services` (≤ 10, WhatsApp list limit: `id`, `name`, `mins`, `price`), and optionally `products`, `capacity_per_day`, `pickup_windows`, `lead_days`, `payments`.

## Connect to real WhatsApp (optional)

1. Create a Meta developer app with the WhatsApp product and its free test number.
2. `cp .env.example .env` and fill in `WA_TOKEN`, `WA_APP_SECRET`, `WA_PHONE_NUMBER_ID`, `WA_WABA_ID`, `WA_APP_ID`, `WA_VERIFY_TOKEN`, `OWNER_WA`, and `PUBLIC_URL`.
3. Expose the server over HTTPS (any reverse proxy or tunnel) and start it: `npm run start:env`.
4. `node --env-file=.env scripts/meta-setup.js` checks the token, subscribes the WhatsApp Business Account to the app, and registers `${PUBLIC_URL}/webhook`.
5. From an allow-listed phone, message **BOOK** to the test number.

Limits worth knowing:

- **24-hour window.** Free-form replies only reach someone who messaged in the last 24h. Customer-started bookings always qualify; owner alerts only reach the owner if they messaged the bot recently.
- **Reminders** outside the 24h window need an approved utility template (`REMINDER_TEMPLATE`), which Meta charges per message. Without one, those reminders are skipped.
- **Test numbers** can only message a small allow-list of recipients.

## Not included

Deployment scripts and hosting configuration are not included: run it behind any HTTPS endpoint you control. There is no LLM in the loop: replies are deterministic and tap-driven.

## License

[MIT](LICENSE) © 2026 Nels Patel
