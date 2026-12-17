'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword } = require('../lib/admin-auth');
const { computeQuote, fillTokens } = require('../lib/quote-math');
const { parseTerms } = require('../lib/quote-pdf');

const PASSWORD = 'correct horse battery staple';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-quotes-'));
Object.assign(process.env, { DATA_DIR: dataDir, ADMIN_PASSWORD_HASH: hashPassword(PASSWORD) });
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const app = require('../server');
let server;
let base;
let cookie = '';

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'CF-Connecting-IP': '192.0.2.50' },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function admin(method, url, body) {
  return fetch(base + url, {
    method,
    headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

// The 512 TR fog light quote, as typed into the editor.
const tony = {
  customer: { name: 'Tony', email: 'tony@example.com', phone: '' },
  title: '512 TR-Style Fog Light Build',
  description: 'Custom fog light set built to match the 512 TR look.',
  leadTime: '6-8 weeks',
  date: '2026-12-05',
  validUntil: '2027-01-04',
  outboundTbd: true,
  sections: [
    { name: 'Design & Build', stage: 'signing', items: [{ name: 'Build fee (waived)', note: 'normally $750', qty: 1, unit: '0' }] },
    {
      name: 'Parts',
      stage: 'parts',
      items: [
        { name: '3D printed housings', qty: 2, unit: '60' },
        { name: '3D printed bezels', qty: 2, unit: '30' },
        { name: 'Resin 3D printed blinker buckets', qty: 2, unit: '100' },
        { name: 'Blinker LEDs', qty: 20, unit: '2.44' },
        { name: 'Blinker LED drivers', qty: 4, unit: '4.38' },
        { name: 'Blinker LED boards', qty: 1, unit: '80' },
        { name: 'Donor fog lights (pair)', qty: 1, unit: '$150.00' },
        { name: '', note: '', qty: 1, unit: '' }, // blank row is ignored
      ],
    },
    { name: 'Plating (blinker buckets)', stage: 'parts', items: [{ name: 'Plating supplies', qty: 1, unit: '510' }] },
    { name: 'Shipping', stage: 'parts', items: [{ name: 'Incoming parts shipping', qty: 1, unit: '125' }] },
  ],
};

test('quotes need the editor login', async () => {
  assert.strictEqual((await fetch(`${base}/api/admin/quotes`)).status, 401);
  assert.strictEqual((await fetch(`${base}/admin/admin-quotes.js`)).status, 404);
});

let quote;
test('a new quote starts from the default sections and terms', async () => {
  const res = await admin('POST', '/api/admin/quotes', {});
  assert.strictEqual(res.status, 201);
  quote = (await res.json()).quote;
  assert.match(quote.number, /^GC-\d{4}-\d{4}-A$/);
  assert.deepStrictEqual(
    quote.sections.map((s) => [s.name, s.stage]),
    [
      ['Design & Build', 'signing'],
      ['Parts', 'parts'],
      ['Shipping', 'parts'],
    ]
  );
  assert.match(quote.terms, /## Acceptance/);
});

test('totals, payment schedule and terms match the 512 TR quote', async () => {
  const res = await admin('PUT', `/api/admin/quotes/${quote.id}`, { ...tony, terms: quote.terms, paymentNote: quote.paymentNote, footnote: quote.footnote });
  assert.strictEqual(res.status, 200);
  quote = (await res.json()).quote;
  assert.strictEqual(quote.sections[1].items.length, 7);
  assert.strictEqual(quote.totals.grandCents, 131132);
  assert.deepStrictEqual(
    quote.totals.schedule.map((r) => [r.label, r.cents]),
    [
      ['Due at signing: design & build (waived)', 0],
      ['Due before parts are ordered: parts, plating & shipping', 131132],
      ['Outbound shipping: invoiced before the lights ship', null],
    ]
  );
  const c = computeQuote(quote);
  const terms = fillTokens(quote.terms, c.tokens);
  assert.match(terms, /\*\*Parts, plating & shipping \(\$1,311\.32\)\*\*/);
  assert.match(terms, /for example, \$45\.90 on the parts payment/);
  assert.match(terms, /waived for this build/);
  assert.strictEqual(parseTerms(terms).length, 12);
  // Warranty: free 90 days, optional 1 year at 75% of the parts ($1,311.32 -> $983.49).
  assert.match(terms, /\*\*Free 90-day warranty:\*\*/);
  assert.match(terms, /1-year extended warranty \(\$983\.49, 75% of the parts cost\)/);
  assert.match(terms, /\*\*Misuse\*\* means/);

  const bad = await admin('PUT', `/api/admin/quotes/${quote.id}`, { ...tony, sections: [{ name: 'Parts', items: [{ name: 'Thing', qty: 0, unit: 'abc' }] }] });
  assert.strictEqual(bad.status, 400);
});

test('the PDF has the quote and terms pages', async () => {
  const res = await admin('GET', `/api/admin/quotes/${quote.id}/pdf`);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /Gils_Customs_Quote_GC-\d{4}-\d{4}-A\.pdf/);
  const pdf = Buffer.from(await res.arrayBuffer()).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-'));
  assert.strictEqual((pdf.match(/\/Type \/Page\b/g) || []).length, 2);
});

test('duplicate makes the next letter; email needs SMTP', async () => {
  const dup = await (await admin('POST', `/api/admin/quotes/${quote.id}/duplicate`)).json();
  assert.match(dup.quote.number, /-[A-Z]$/);
  assert.notStrictEqual(dup.quote.number, quote.number);
  assert.strictEqual(dup.quote.status, 'draft');
  assert.strictEqual(dup.quote.totals.grandCents, 131132);

  // Same date -> next letter.
  const again = await (await admin('PUT', `/api/admin/quotes/${dup.quote.id}`, { ...tony, date: '2026-12-05' })).json();
  assert.strictEqual(again.quote.date, '2026-12-05');

  assert.strictEqual((await admin('POST', `/api/admin/quotes/${quote.id}/email`, {})).status, 503);
  assert.strictEqual((await admin('DELETE', `/api/admin/quotes/${dup.quote.id}`)).status, 200);
  const list = await (await admin('GET', '/api/admin/quotes')).json();
  assert.deepStrictEqual(
    list.quotes.map((q) => q.id),
    [quote.id]
  );
});

test('discounts: $ off, % off a section, % off the whole quote', async () => {
  const q = (await (await admin('POST', '/api/admin/quotes', {})).json()).quote;
  const sections = [
    {
      name: 'Design & Build',
      stage: 'signing',
      items: [
        { name: 'Build fee', qty: 1, unit: '750' },
        { kind: 'discount', name: 'Build fee waived', note: 'Returning customer', mode: 'section', value: '100' },
      ],
    },
    {
      name: 'Parts',
      stage: 'parts',
      items: [
        { name: 'Projectors', qty: 2, unit: '100' },
        { kind: 'discount', name: 'Bulk order', mode: 'amount', value: '$25' },
        { kind: 'discount', name: 'Military discount', mode: 'quote', value: '10%' },
        { kind: 'discount', name: '', mode: 'amount', value: '' }, // blank row ignored
      ],
    },
  ];
  const res = await admin('PUT', `/api/admin/quotes/${q.id}`, { ...q, sections, outboundTbd: true });
  assert.strictEqual(res.status, 200);
  const saved = (await res.json()).quote;
  assert.strictEqual(saved.sections[1].items.length, 3);
  // Build: 750 - 100% = 0 (waived). Parts: 200 - 25 - 10% of 950 (95) = 80.
  assert.strictEqual(saved.totals.signingCents, 0);
  assert.strictEqual(saved.totals.partsCents, 8000);
  assert.strictEqual(saved.totals.grandCents, 8000);
  assert.strictEqual(saved.totals.discountCents, 75000 + 2500 + 9500);
  assert.match(saved.totals.schedule[0].label, /\(waived\)$/);

  const c = computeQuote(saved);
  assert.match(fillTokens(saved.terms, c.tokens), /waived for this build/);

  // The PDF still builds with negative lines.
  const pdf = await admin('GET', `/api/admin/quotes/${q.id}/pdf`);
  assert.strictEqual(pdf.status, 200);

  // Bad discounts are refused.
  const bad = (items) => admin('PUT', `/api/admin/quotes/${q.id}`, { ...q, sections: [{ name: 'Parts', stage: 'parts', items }] });
  assert.strictEqual((await bad([{ name: 'X', qty: 1, unit: '10' }, { kind: 'discount', name: 'Too much', mode: 'section', value: '150' }])).status, 400);
  assert.strictEqual((await bad([{ name: 'X', qty: 1, unit: '10' }, { kind: 'discount', name: 'Too big', mode: 'amount', value: '50' }])).status, 400, 'total below zero');
  assert.strictEqual((await bad([{ name: 'X', qty: 1, unit: '10' }, { kind: 'discount', name: '', mode: 'amount', value: '5' }])).status, 400, 'needs a label');
});

test('a contact form request starts a quote, with its photos', async () => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({
    name: 'Riley Rider',
    email: 'Riley@Example.com',
    phone: '253-555-0101',
    year: '2021',
    vehicle: 'Yamaha MT-07',
    service: 'moto',
    heard: 'Instagram',
    source: 'Contact page',
    message: 'Want sequential signals and a halo headlight.',
    ack: 'yes',
    started_at: '0',
  }))
    fd.append(k, v);
  fd.append('photos', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }), 'my bike.jpg');
  const res = await fetch(`${base}/api/contact`, { method: 'POST', body: fd, headers: { Accept: 'application/json', 'CF-Connecting-IP': '203.0.113.77' } });
  assert.strictEqual(res.status, 200);

  const list = await (await admin('GET', '/api/admin/quotes')).json();
  assert.strictEqual(list.statuses.request, 'New request');
  const q = list.quotes.find((x) => x.status === 'request');
  assert.ok(q, 'a quote was started');
  assert.deepStrictEqual(q.customer, { name: 'Riley Rider', email: 'riley@example.com', phone: '253-555-0101' });
  assert.strictEqual(q.title, '2021 Yamaha MT-07: Motorcycle');
  assert.strictEqual(q.description, 'Want sequential signals and a halo headlight.');
  assert.deepStrictEqual(
    q.sections[0].items.map((i) => [i.name, i.unitCents, i.note]),
    [['Build fee: Motorcycle', 55000, 'Flat build fee']]
  );
  assert.strictEqual(q.totals.grandCents, 55000);
  assert.match(q.notes, /Heard about us: Instagram/);
  assert.match(q.notes, /Photos: 1/);
  assert.deepStrictEqual(q.request.photos, ['1-my_bike.jpg']);

  // Its photo opens for you, and only for you.
  const photo = await admin('GET', `/api/admin/quotes/${q.id}/photos/1-my_bike.jpg`);
  assert.strictEqual(photo.status, 200);
  assert.strictEqual(photo.headers.get('cache-control'), 'no-store, private');
  assert.strictEqual((await fetch(`${base}/api/admin/quotes/${q.id}/photos/1-my_bike.jpg`)).status, 401);
  assert.strictEqual((await admin('GET', `/api/admin/quotes/${q.id}/photos/..%2F..%2Fquotes.json`)).status, 404);

  // Working on it keeps where it came from; a copy doesn't.
  const saved = (await (await admin('PUT', `/api/admin/quotes/${q.id}`, { ...q, status: 'draft' })).json()).quote;
  assert.strictEqual(saved.status, 'draft');
  assert.strictEqual(saved.request.submissionId, q.request.submissionId);
  const dup = (await (await admin('POST', `/api/admin/quotes/${q.id}/duplicate`)).json()).quote;
  assert.strictEqual(dup.request, undefined);
});
