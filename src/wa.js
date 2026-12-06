// WhatsApp Cloud API sender plus message builders. The builders clip text to
// Meta's limits, because one over-long row title makes the whole send fail with a 400.

const LIMITS = {
  listButton: 20,
  rowTitle: 24,
  rowDescription: 72,
  sectionTitle: 24,
  rows: 10,
  replyButtons: 3,
  buttonTitle: 20,
  body: 1024,
  header: 60,
  footer: 60,
};

export const clip = (s, n) => {
  const str = String(s ?? "");
  return str.length <= n ? str : `${str.slice(0, n - 1)}…`;
};

export function text(to, body) {
  return { messaging_product: "whatsapp", to, type: "text", text: { body: clip(body, 4096), preview_url: false } };
}

// rows: [{ id, title, description? }]; one section, at most 10 rows.
export function list(to, { header, body, footer, button, sectionTitle, rows }) {
  if (!rows.length) throw new Error("list() needs at least one row");
  const interactive = {
    type: "list",
    body: { text: clip(body, LIMITS.body) },
    action: {
      button: clip(button, LIMITS.listButton),
      sections: [
        {
          title: clip(sectionTitle || "Options", LIMITS.sectionTitle),
          rows: rows.slice(0, LIMITS.rows).map((r) => ({
            id: String(r.id).slice(0, 200),
            title: clip(r.title, LIMITS.rowTitle),
            ...(r.description ? { description: clip(r.description, LIMITS.rowDescription) } : {}),
          })),
        },
      ],
    },
  };
  if (header) interactive.header = { type: "text", text: clip(header, LIMITS.header) };
  if (footer) interactive.footer = { text: clip(footer, LIMITS.footer) };
  return { messaging_product: "whatsapp", to, type: "interactive", interactive };
}

// buttons: [{ id, title }]; at most 3.
export function buttons(to, { header, body, footer, buttons: btns }) {
  const interactive = {
    type: "button",
    body: { text: clip(body, LIMITS.body) },
    action: {
      buttons: btns.slice(0, LIMITS.replyButtons).map((b) => ({
        type: "reply",
        reply: { id: String(b.id).slice(0, 256), title: clip(b.title, LIMITS.buttonTitle) },
      })),
    },
  };
  if (header) interactive.header = { type: "text", text: clip(header, LIMITS.header) };
  if (footer) interactive.footer = { text: clip(footer, LIMITS.footer) };
  return { messaging_product: "whatsapp", to, type: "interactive", interactive };
}

export function template(to, name, lang, params) {
  return {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: lang },
      components: [{ type: "body", parameters: params.map((p) => ({ type: "text", text: String(p) })) }],
    },
  };
}

// Real sender when a token is configured, otherwise a dry-run sender that records
// payloads (used by tests and the simulator).
export function makeSender({ token = process.env.WA_TOKEN, graphVersion = process.env.GRAPH_VERSION || "v23.0", log = console } = {}) {
  if (!token) {
    const sent = [];
    const send = async (phoneNumberId, payload) => {
      sent.push({ phoneNumberId, payload });
      return { ok: true, dryRun: true };
    };
    send.sent = sent;
    send.dryRun = true;
    send.forwardImage = async (phoneNumberId, mediaId, to, caption) => send(phoneNumberId, image(to, mediaId, caption));
    return send;
  }
  const real = async (phoneNumberId, payload) => {
    const res = await fetch(`https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      log.error(`[wa] send failed ${res.status} to=${payload.to} type=${payload.type}: ${JSON.stringify(json.error ?? json).slice(0, 400)}`);
      return { ok: false, status: res.status, error: json.error };
    }
    return { ok: true, id: json.messages?.[0]?.id };
  };
  // Media ids from incoming messages can't be sent on directly: download the file,
  // upload it again, then send the new id (used to show reference photos to the owner).
  real.forwardImage = async (phoneNumberId, mediaId, to, caption) => {
    try {
      const auth = { Authorization: `Bearer ${token}` };
      const meta = await (await fetch(`https://graph.facebook.com/${graphVersion}/${mediaId}`, { headers: auth })).json();
      if (!meta.url) throw new Error(`no url for media ${mediaId}`);
      const bytes = await (await fetch(meta.url, { headers: auth })).arrayBuffer();
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("type", meta.mime_type || "image/jpeg");
      form.append("file", new Blob([bytes], { type: meta.mime_type || "image/jpeg" }), "reference.jpg");
      const up = await (await fetch(`https://graph.facebook.com/${graphVersion}/${phoneNumberId}/media`, { method: "POST", headers: auth, body: form })).json();
      if (!up.id) throw new Error(`upload failed: ${JSON.stringify(up.error ?? up).slice(0, 200)}`);
      return real(phoneNumberId, image(to, up.id, caption));
    } catch (err) {
      log.error(`[wa] forwardImage failed: ${err.message}`);
      return { ok: false };
    }
  };
  return real;
}

export function image(to, mediaId, caption) {
  return { messaging_product: "whatsapp", to, type: "image", image: { id: mediaId, ...(caption ? { caption: clip(caption, 1024) } : {}) } };
}
