// Deposits, provider "manual": the customer pays the business directly (EFT or
// mobile money) with a booking reference, tells the bot they've paid, and the owner
// confirms with "PAID <id>". Money never passes through this system, and no card or
// account data is stored. A payment gateway can be
// added later by returning a payment link from paymentInstructions() instead.

export function depositFor(biz, svc) {
  const p = biz.payments;
  if (!p || p.mode !== "deposit") return null;
  if (p.deposit_percent) return Math.max(1, Math.round(((svc.price ?? 0) * p.deposit_percent) / 100));
  return p.deposit ?? null;
}

export const holdMinutes = (biz) => biz.payments?.hold_minutes ?? 120;

export const refFor = (booking) => `B${booking.id}`;

export function paymentInstructions(biz, booking) {
  const cur = biz.currency ?? "$";
  return String(biz.payments?.instructions ?? "")
    .replaceAll("{ref}", refFor(booking))
    .replaceAll("{amount}", `${cur}${booking.deposit}`);
}

export function validatePayments(biz) {
  const p = biz.payments;
  if (!p || p.mode === "none") return;
  if (p.mode !== "deposit") throw new Error(`business "${biz.id}": payments.mode must be "deposit" or "none"`);
  if (!p.instructions) throw new Error(`business "${biz.id}": payments.instructions is required (where to pay, use {ref} for the reference)`);
  if (!(p.deposit > 0) && !(p.deposit_percent > 0)) throw new Error(`business "${biz.id}": set payments.deposit or payments.deposit_percent`);
}
