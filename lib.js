// Pure helper functions (no external dependencies) so they can be unit-tested.

export function todayISO(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

// Whole days from `fromISO` to `toISO` (both YYYY-MM-DD, treated as UTC dates).
export function daysBetween(fromISO, toISO) {
  const a = Date.parse(`${fromISO}T00:00:00Z`);
  const b = Date.parse(`${toISO}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

export function computeStatus(inv, today) {
  if (inv.status === 'paid') return 'paid';
  return inv.due_date < today ? 'overdue' : 'due_soon';
}

export function isEmail(s) {
  return typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
}

export function fmtMoney(amount, currency = 'USD') {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(amount));
  } catch {
    return `${currency} ${Number(amount).toFixed(2)}`;
  }
}

export const NO_PAY_LINK_TEXT = 'reply to this email for payment details';

// Fills {{placeholders}}. Uses a replacer function so characters like "$&" in a
// client's name can never corrupt the message.
export function renderTemplate(template, inv, senderName = '') {
  const vars = {
    client_name: inv.client_name,
    invoice_id: inv.invoice_number,
    amount: fmtMoney(inv.amount, inv.currency),
    due_date: inv.due_date,
    pay_link: inv.pay_link && String(inv.pay_link).trim() ? String(inv.pay_link).trim() : NO_PAY_LINK_TEXT,
    sender_name: senderName
  };
  return String(template).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// Chooses which automatic step (if any) should go out today.
// - a step is due once the invoice is `day_offset` days past due
// - it is only sent within `grace` days of that date (covers short server downtime)
// - steps already sent (step_order <= lastStepSent) are never repeated
// - if several qualify, only the most advanced one is sent (no spam)
export function pickStep(steps, daysOverdue, lastStepSent = 0, grace = 2) {
  const due = steps.filter(
    (s) =>
      s.active !== false &&
      s.step_order > lastStepSent &&
      daysOverdue >= s.day_offset &&
      daysOverdue - s.day_offset <= grace
  );
  if (!due.length) return null;
  return due.reduce((a, b) => (b.day_offset > a.day_offset ? b : a));
}
