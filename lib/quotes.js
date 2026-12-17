'use strict';

// Quotes made in the editor (Quotes tab): saved in data/quotes.json and
// exported as PDFs in the Gils Customs quote format (lib/quote-pdf.js).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { computeQuote } = require('./quote-math');
const { quotePdf } = require('./quote-pdf');
const { DEFAULT_TERMS, DEFAULT_PAYMENT_NOTE, DEFAULT_FOOTNOTE } = require('./quote-terms');

const STATUSES = { request: 'New request', draft: 'Draft', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' };
const YMD = /^\d{4}-\d{2}-\d{2}$/;

const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const addDays = (ymd, n) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const letters = (n) => (n < 26 ? String.fromCharCode(65 + n) : letters(Math.floor(n / 26) - 1) + String.fromCharCode(65 + (n % 26)));

function createQuoteStore(file) {
  let quotes = [];
  try {
    quotes = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`[quotes] quotes.json could not be read (${e.message}); moved it to ${aside}`);
    }
  }
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(quotes, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  // GC-2026-1204-A, -B, ... per day
  function nextNumber(date) {
    const prefix = `GC-${date.slice(0, 4)}-${date.slice(5, 7)}${date.slice(8, 10)}-`;
    const used = new Set(quotes.map((q) => q.number));
    for (let n = 0; ; n++) if (!used.has(prefix + letters(n))) return prefix + letters(n);
  }
  return {
    all: () => quotes,
    get: (id) => quotes.find((q) => q.id === id),
    create(data) {
      const now = new Date().toISOString();
      const q = { id: `q_${crypto.randomBytes(5).toString('hex')}`, number: nextNumber(data.date), createdAt: now, updatedAt: now, ...data };
      quotes.unshift(q);
      save();
      return q;
    },
    update(id, data) {
      const q = quotes.find((x) => x.id === id);
      Object.assign(q, data, { updatedAt: new Date().toISOString() });
      save();
      return q;
    },
    remove(id) {
      quotes = quotes.filter((q) => q.id !== id);
      save();
    },
  };
}

// What the editor sent -> a clean quote, or errors.
function parseQuote(b, clean, EMAIL_RE) {
  const errors = [];
  const str = (v, max) => clean(typeof v === 'string' ? v : '', max);
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').replace(/[^\S\n]+\n/g, '\n').slice(0, max).trim() : '');
  const customer = { name: str((b.customer || {}).name, 100), email: str((b.customer || {}).email, 200).toLowerCase(), phone: str((b.customer || {}).phone, 40) };
  if (customer.email && !EMAIL_RE.test(customer.email)) errors.push("The customer's email doesn't look right.");
  const date = YMD.test(b.date) ? b.date : today();
  const validUntil = YMD.test(b.validUntil) ? b.validUntil : '';
  const sections = [];
  for (const s of Array.isArray(b.sections) ? b.sections.slice(0, 15) : []) {
    const name = str(s && s.name, 80);
    const items = [];
    for (const i of Array.isArray(s && s.items) ? s.items.slice(0, 50) : []) {
      // Discount line: $ off, % off this section, or % off the whole quote.
      if (i && i.kind === 'discount') {
        const label = str(i.name, 150);
        const mode = ['amount', 'section', 'quote'].includes(i.mode) ? i.mode : 'amount';
        const value = Number(String(i.value ?? '').replace(/[$%,\s]/g, ''));
        if (!label && !i.value) continue;
        if (!label) errors.push(`Give every discount in "${name || 'a section'}" a label.`);
        if (mode === 'amount' ? !(value > 0 && value <= 1000000) : !(value > 0 && value <= 100)) {
          errors.push(`Check the discount "${label || 'untitled'}": ${mode === 'amount' ? 'a dollar amount above 0' : 'a percent from 1 to 100'}.`);
        }
        items.push({ kind: 'discount', name: label, note: str(i.note, 300), mode, value: mode === 'amount' ? Math.round(value * 100) : Math.round(value * 100) / 100 });
        continue;
      }
      const itemName = str(i && i.name, 150);
      const qty = Math.round(Number(i && i.qty) * 100) / 100;
      const unit = Number(String((i && i.unit) ?? '').replace(/[$,\s]/g, ''));
      if (!itemName && !(i && i.unit)) continue; // blank row
      if (!itemName) errors.push(`Give every item in "${name || 'a section'}" a name.`);
      if (!(qty > 0 && qty <= 100000)) errors.push(`Check the quantity for "${itemName || 'an item'}".`);
      if (!Number.isFinite(unit) || Math.abs(unit) > 1000000) errors.push(`Check the price for "${itemName || 'an item'}".`);
      items.push({ name: itemName, note: str(i && i.note, 300), qty, unitCents: Math.round(unit * 100) });
    }
    if (!name && !items.length) continue;
    if (!name) errors.push('Give every section a name.');
    sections.push({ name, stage: s.stage === 'signing' ? 'signing' : 'parts', items });
  }
  if (!errors.length && computeQuote({ sections, outboundTbd: false, customer: {} }).grandTotal < 0) errors.push('The discounts are bigger than the quote total.');
  return {
    errors,
    data: {
      status: STATUSES[b.status] ? b.status : 'draft',
      customer,
      title: str(b.title, 150),
      description: text(b.description, 2000),
      leadTime: str(b.leadTime, 60),
      date,
      validUntil,
      sections,
      outboundTbd: b.outboundTbd !== false,
      paymentNote: str(b.paymentNote, 150),
      footnote: text(b.footnote, 400),
      terms: text(b.terms, 20000),
      notes: text(b.notes, 2000),
    },
  };
}

function mountQuotes(app, { dataDir, auth, mail, clean, EMAIL_RE }) {
  const store = createQuoteStore(path.join(dataDir, 'quotes.json'));
  const withTotals = (q) => {
    const c = computeQuote(q);
    return { ...q, totals: { grandCents: c.grandTotal, signingCents: c.signingTotal, partsCents: c.partsTotal, discountCents: c.discountTotal, schedule: c.schedule } };
  };
  const fileName = (q) => `Gils_Customs_Quote_${q.number}.pdf`;
  const blank = () => {
    const date = today();
    return {
      status: 'draft',
      customer: { name: '', email: '', phone: '' },
      title: '',
      description: '',
      leadTime: '',
      date,
      validUntil: addDays(date, 30),
      sections: [
        { name: 'Design & Build', stage: 'signing', items: [{ name: 'Build fee', note: 'Design, assembly & testing', qty: 1, unitCents: 0 }] },
        { name: 'Parts', stage: 'parts', items: [] },
        { name: 'Shipping', stage: 'parts', items: [{ name: 'Incoming parts shipping', note: 'Shipping of parts & materials to shop', qty: 1, unitCents: 0 }] },
      ],
      outboundTbd: true,
      paymentNote: DEFAULT_PAYMENT_NOTE,
      footnote: DEFAULT_FOOTNOTE,
      terms: DEFAULT_TERMS,
      notes: '',
    };
  };

  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '200kb' }));

  api.get('/', (req, res) => res.json({ ok: true, quotes: store.all().map(withTotals), statuses: STATUSES, defaults: { terms: DEFAULT_TERMS, paymentNote: DEFAULT_PAYMENT_NOTE, footnote: DEFAULT_FOOTNOTE } }));

  api.post('/', (req, res) => {
    const base = blank();
    const { errors, data } = parseQuote({ ...base, ...(req.body || {}), sections: (req.body || {}).sections || base.sections.map((s) => ({ ...s, items: s.items.map((i) => ({ ...i, unit: i.unitCents / 100 })) })) }, clean, EMAIL_RE);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    res.status(201).json({ ok: true, quote: withTotals(store.create(data)) });
  });

  api.put('/:id', (req, res) => {
    const q = store.get(req.params.id);
    if (!q) return res.status(404).json({ ok: false, message: 'That quote no longer exists.' });
    const { errors, data } = parseQuote(req.body || {}, clean, EMAIL_RE);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    res.json({ ok: true, quote: withTotals(store.update(q.id, data)) });
  });

  // A copy with a new number (a revision, or a similar build for someone else).
  api.post('/:id/duplicate', (req, res) => {
    const q = store.get(req.params.id);
    if (!q) return res.status(404).json({ ok: false, message: 'That quote no longer exists.' });
    const date = today();
    const { id, number, createdAt, updatedAt, sentAt, request, ...rest } = q;
    res.status(201).json({ ok: true, quote: withTotals(store.create({ ...structuredClone(rest), status: 'draft', date, validUntil: addDays(date, 30) })) });
  });

  api.delete('/:id', (req, res) => {
    if (!store.get(req.params.id)) return res.status(404).json({ ok: false, message: 'That quote no longer exists.' });
    store.remove(req.params.id);
    res.json({ ok: true });
  });

  api.get('/:id/pdf', async (req, res) => {
    const q = store.get(req.params.id);
    if (!q) return res.status(404).json({ ok: false, message: 'That quote no longer exists.' });
    res
      .type('pdf')
      .set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${fileName(q)}"`)
      .send(await quotePdf(q));
  });

  api.post('/:id/email', async (req, res) => {
    const q = store.get(req.params.id);
    if (!q) return res.status(404).json({ ok: false, message: 'That quote no longer exists.' });
    if (!mail.transporter) return res.status(503).json({ ok: false, message: 'Email (SMTP) is not set up on the server.' });
    if (!EMAIL_RE.test(q.customer.email)) return res.status(400).json({ ok: false, message: "Add the customer's email and save first." });
    const first = (q.customer.name || '').split(/\s+/)[0] || 'there';
    const extra = clean(String((req.body || {}).message || ''), 2000);
    try {
      await mail.transporter.sendMail({
        from: { name: 'Gils Customs', address: mail.MAIL_FROM },
        to: q.customer.name ? { name: q.customer.name, address: q.customer.email } : q.customer.email,
        replyTo: mail.MAIL_TO,
        bcc: mail.MAIL_TO,
        subject: `Your Gils Customs quote${q.title ? `: ${q.title}` : ''} (${q.number})`.slice(0, 200),
        text:
          `Hi ${first},\n\nThanks for reaching out! Your quote${q.title ? ` for the ${q.title}` : ''} is attached (${q.number}). ` +
          'Page 1 has the parts, costs and payment schedule, and page 2 has the terms.\n\n' +
          (extra ? `${extra}\n\n` : '') +
          'To move forward, just reply to this email, or sign page 2 and send it back. Questions are welcome too.\n\nThanks,\nDavid\nGils Customs',
        attachments: [{ filename: fileName(q), content: await quotePdf(q), contentType: 'application/pdf' }],
      });
    } catch (e) {
      console.error('[quotes] email failed', e.message);
      return res.status(502).json({ ok: false, message: `Couldn't send it: ${e.message}` });
    }
    const updated = store.update(q.id, { sentAt: new Date().toISOString(), status: q.status === 'draft' ? 'sent' : q.status });
    res.json({ ok: true, quote: withTotals(updated), message: `Sent to ${q.customer.email} (you got a copy).` });
  });

  // Photos the customer attached to their contact form request.
  api.get('/:id/photos/:name', (req, res) => {
    const q = store.get(req.params.id);
    const name = String(req.params.name);
    if (!q || !q.request || !q.request.photos.includes(name)) return res.status(404).json({ ok: false, message: 'Photo not found.' });
    res.set('Cache-Control', 'no-store, private').sendFile(path.join(dataDir, 'uploads', q.request.submissionId, name));
  });

  app.use('/api/admin/quotes', api);

  // A quote started from a contact form request, waiting in the Quotes tab
  // as a "New request" with everything the customer sent.
  function startFromRequest(r) {
    const base = blank();
    const vehicle = [r.year, r.vehicle].filter(Boolean).join(' ');
    const fee = r.service.fee || 0;
    const feeItem = {
      name: fee ? `Build fee: ${r.service.name}` : 'Build fee',
      note: fee ? (r.service.flat ? 'Flat build fee' : 'Starting build fee: adjust once the build is specced') : 'Custom quote',
      qty: 1,
      unitCents: fee * 100,
    };
    const received = new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles', dateStyle: 'medium', timeStyle: 'short' });
    const notes = [
      `From the contact form, ${received}.`,
      r.heard && `Heard about us: ${r.heard}`,
      r.source && `Sent from: ${r.source}`,
      `Photos: ${r.photos.length || 'none'}`,
      `Submission ID: ${r.submissionId}`,
    ]
      .filter(Boolean)
      .join('\n');
    return store.create({
      ...base,
      status: 'request',
      customer: { name: clean(r.name, 100), email: clean(r.email, 200).toLowerCase(), phone: clean(r.phone, 40) },
      title: clean(`${vehicle ? `${vehicle}: ` : ''}${r.service.name}`, 150),
      description: String(r.message || '').slice(0, 2000),
      sections: [{ ...base.sections[0], items: [feeItem] }, ...base.sections.slice(1)],
      notes,
      request: { submissionId: r.submissionId, photos: r.photos, receivedAt: new Date().toISOString() },
    });
  }

  return { store, startFromRequest };
}

module.exports = { mountQuotes, parseQuote };
