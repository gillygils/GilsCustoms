'use strict';

// Totals, payment schedule and terms tokens for a quote. Used by the editor
// API and the PDF so both always agree.

const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// "2026-12-05" -> "December 5, 2026"
const longDate = (ymd) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return '';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
};

// ["Parts", "Plating (blinker buckets)", "Shipping"] -> "parts, plating & shipping"
function listNames(names) {
  const n = names.map((s) => s.replace(/\s*\([^)]*\)/g, '').trim().toLowerCase()).filter(Boolean);
  if (n.length < 2) return n.join('');
  return `${n.slice(0, -1).join(', ')} & ${n[n.length - 1]}`;
}
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function computeQuote(q) {
  // Items first; then discounts, which can take a % of their section's items
  // or of every item on the quote.
  const itemsOf = (s) => s.items.filter((i) => i.kind !== 'discount');
  const lineCents = (i) => Math.round(i.qty * i.unitCents);
  const sectionBase = (s) => itemsOf(s).reduce((sum, i) => sum + lineCents(i), 0);
  const quoteBase = q.sections.reduce((sum, s) => sum + sectionBase(s), 0);
  const discountCents = (d, s) =>
    d.mode === 'amount' ? d.value : Math.round(((d.mode === 'quote' ? quoteBase : sectionBase(s)) * d.value) / 100);
  let discountTotal = 0;
  const sections = q.sections.map((s) => {
    const items = s.items.map((i) => {
      if (i.kind !== 'discount') return { ...i, amountCents: lineCents(i) };
      const off = discountCents(i, s);
      discountTotal += off;
      return { ...i, amountCents: -off };
    });
    return { ...s, items, subtotalCents: items.reduce((sum, i) => sum + i.amountCents, 0) };
  });
  const signing = sections.filter((s) => s.stage === 'signing');
  const parts = sections.filter((s) => s.stage !== 'signing');
  const signingTotal = signing.reduce((sum, s) => sum + s.subtotalCents, 0);
  const partsTotal = parts.reduce((sum, s) => sum + s.subtotalCents, 0);
  const grandTotal = signingTotal + partsTotal;

  const schedule = [];
  if (signing.length) {
    schedule.push({ label: `Due at signing: ${listNames(signing.map((s) => s.name))}${signingTotal === 0 ? ' (waived)' : ''}`, cents: signingTotal });
  }
  if (parts.length) schedule.push({ label: `Due before parts are ordered: ${listNames(parts.map((s) => s.name))}`, cents: partsTotal });
  // A build-fee-only quote: parts come later, at cost.
  if (q.partsExcluded) schedule.push({ label: 'Parts: billed at cost once your build is specced', cents: null });
  if (q.outboundTbd) schedule.push({ label: 'Outbound shipping: invoiced before the lights ship', cents: null });

  const tokens = {
    grandTotal: money(grandTotal),
    signingTotal: money(signingTotal),
    partsTotal: q.partsExcluded ? 'billed at cost' : money(partsTotal),
    partsLabel: q.partsExcluded && !parts.length ? 'Parts' : capital(listNames(parts.map((s) => s.name)) || 'parts'),
    partsPayPalFee: q.partsExcluded ? 'an extra $3.50 for every $100' : money(Math.round(partsTotal * 0.035)),
    buildFeeTerms:
      signingTotal === 0 ? 'waived for this build. No payment is due at signing.' : `${money(signingTotal)} is due at signing to start design work.`,
    customer: q.customer.name || 'the customer',
    leadTime: q.leadTime || 'the estimate on page 1',
  };
  return { sections, signingTotal, partsTotal, grandTotal, schedule, tokens, discountTotal };
}

// "plus parts at cost and outbound shipping", or '' when nothing is extra.
const extras = (q) => {
  const e = [q.partsExcluded && 'parts at cost', q.outboundTbd && 'outbound shipping'].filter(Boolean);
  return e.length ? ` plus ${e.join(' and ')}` : '';
};

const fillTokens = (text, tokens) => String(text || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in tokens ? tokens[k] : m));

module.exports = { computeQuote, fillTokens, money, longDate, extras };
