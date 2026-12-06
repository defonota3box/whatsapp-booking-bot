import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp, verifySignature } from "../src/server.js";
import { runReminders } from "../src/reminders.js";
import { T0, setup } from "./helpers.js";

test("signature check", () => {
  const raw = Buffer.from('{"a":1}');
  const sig = "sha256=" + createHmac("sha256", "s3cret").update(raw).digest("hex");
  assert.equal(verifySignature(raw, sig, "s3cret"), true);
  assert.equal(verifySignature(raw, sig, "other"), false);
  assert.equal(verifySignature(raw, undefined, "s3cret"), false);
  assert.equal(verifySignature(raw, "sha256=abc", "s3cret"), false);
  assert.equal(verifySignature(raw, sig, ""), false);
});

test("http: verify handshake, signed POST, unsigned POST", async () => {
  const s = setup();
  const server = createApp({ bot: s.bot, appSecret: "s3cret", verifyToken: "vt", log: { warn() {}, error() {} } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "42");
    r = await fetch(`${base}/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42`);
    assert.equal(r.status, 403);

    const body = JSON.stringify(s.msg("15550100002", { type: "text", text: { body: "book" } }));
    r = await fetch(`${base}/webhook`, { method: "POST", body });
    assert.equal(r.status, 401);
    const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
    r = await fetch(`${base}/webhook`, { method: "POST", body, headers: { "x-hub-signature-256": sig } });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(s.last().interactive.type, "list");
    r = await fetch(`${base}/health`);
    assert.equal(r.status, 200);
  } finally {
    server.close();
  }
});

test("reminders: free text inside the 24h window, template outside, skip otherwise", async () => {
  const s = setup();
  process.env.WA_PHONE_NUMBER_ID = "PNID";
  const quiet = { info() {} };
  // three bookings for tomorrow 10:00, made yesterday
  const ins = s.db.prepare("INSERT INTO bookings (biz, wa, name, service_id, service_name, date, start_min, end_min, created) VALUES ('demo', ?, 'X', 'cut', 'Cut & style', '2026-10-21', 600, 660, ?)");
  ins.run("A", T0 - 86400_000);
  ins.run("B", T0 - 86400_000);
  ins.run("C", T0 - 86400_000);
  s.db.prepare("INSERT INTO customers (biz, wa, last_inbound) VALUES ('demo','A',?)").run(T0 - 3600_000);
  const at = T0 + 3 * 3600_000; // 11:00 the day before: 23h to go
  await runReminders({ db: s.db, businesses: s.businesses, send: s.send, now: at, template: "", log: quiet });
  const sent = s.send.sent.map((x) => x.payload);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "A");
  assert.match(sent[0].text.body, /Reminder/);
  const state = Object.fromEntries(s.db.prepare("SELECT wa, reminded FROM bookings").all().map((r) => [r.wa, r.reminded]));
  assert.deepEqual(state, { A: 1, B: -1, C: -1 });

  // with a template configured, outside-window customers get the template
  s.db.prepare("UPDATE bookings SET reminded = 0 WHERE wa IN ('B','C')").run();
  await runReminders({ db: s.db, businesses: s.businesses, send: s.send, now: at, template: "booking_reminder", log: quiet });
  const tpl = s.send.sent.slice(1).map((x) => x.payload);
  assert.equal(tpl.length, 2);
  assert.equal(tpl[0].type, "template");
  assert.equal(tpl[0].template.components[0].parameters.length, 4);
});
