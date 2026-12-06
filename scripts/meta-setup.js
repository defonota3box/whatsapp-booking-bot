// One-off Meta wiring, run after your .env has real values and the bot is reachable over HTTPS:
//   node --env-file=.env scripts/meta-setup.js
// 1. checks the token can see the phone number
// 2. subscribes the WhatsApp Business Account to the app (without this, webhooks never arrive)
// 3. if WA_APP_ID is set, registers the webhook URL + verify token on the app and subscribes to "messages"
const { WA_TOKEN, WA_APP_SECRET, WA_APP_ID, WA_PHONE_NUMBER_ID, WA_WABA_ID, WA_VERIFY_TOKEN, GRAPH_VERSION = "v23.0", PUBLIC_URL } = process.env;
const G = `https://graph.facebook.com/${GRAPH_VERSION}`;

const missing = ["WA_TOKEN", "WA_APP_SECRET", "WA_PHONE_NUMBER_ID", "WA_WABA_ID", "WA_VERIFY_TOKEN", "PUBLIC_URL"].filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing in env: ${missing.join(", ")}`);
  process.exit(1);
}

async function call(method, path, { token = WA_TOKEN, body } = {}) {
  const res = await fetch(`${G}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: body ? new URLSearchParams(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json };
}

const step = (ok, label, detail = "") => console.log(`${ok ? "✅" : "❌"} ${label}${detail ? `: ${detail}` : ""}`);

const phone = await call("GET", `/${WA_PHONE_NUMBER_ID}?fields=display_phone_number,verified_name,quality_rating`);
step(phone.ok, "Token can read the phone number", phone.ok ? `${phone.json.display_phone_number} (${phone.json.verified_name})` : JSON.stringify(phone.json.error?.message));
if (!phone.ok) process.exit(1);

const sub = await call("POST", `/${WA_WABA_ID}/subscribed_apps`);
step(sub.ok, "WhatsApp account subscribed to the app", sub.ok ? "" : JSON.stringify(sub.json.error?.message));

if (WA_APP_ID) {
  const appToken = `${WA_APP_ID}|${WA_APP_SECRET}`;
  const hook = await call("POST", `/${WA_APP_ID}/subscriptions`, {
    token: appToken,
    body: { object: "whatsapp_business_account", callback_url: `${PUBLIC_URL}/webhook`, verify_token: WA_VERIFY_TOKEN, fields: "messages" },
  });
  step(hook.ok, "Webhook registered on the app", hook.ok ? `${PUBLIC_URL}/webhook, field "messages"` : JSON.stringify(hook.json.error?.message));
} else {
  console.log(`ℹ️  WA_APP_ID not set. Set the webhook by hand in the app dashboard:
   WhatsApp → Configuration → Callback URL: ${PUBLIC_URL}/webhook
   Verify token: (the WA_VERIFY_TOKEN value in your .env)
   Then under Webhook fields, subscribe to "messages".`);
}
console.log(`\nNext: from your phone, send "BOOK" to ${phone.json.display_phone_number}.`);
