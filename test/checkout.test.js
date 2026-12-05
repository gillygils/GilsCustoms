'use strict';

// Buy now: shipping & tax quote, PayPal order and capture, label purchase.
// PayPal and Shippo are replaced by small fake servers.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { hashPassword } = require('../lib/admin-auth');

const PASSWORD = 'correct horse battery staple';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-checkout-'));

// ---- Fake PayPal + Shippo ---------------------------------------------------
const calls = [];
let declineNext = false;
const paypalOrders = new Map();
const fake = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw && req.headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw;
    calls.push({ method: req.method, url: req.url, body, headers: req.headers });
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (req.url === '/v1/oauth2/token') {
      const auth = Buffer.from(req.headers.authorization.split(' ')[1], 'base64').toString();
      if (auth !== 'client-123:secret-456') return send(401, { error_description: 'Client Authentication failed' });
      return send(200, { access_token: 'tok', expires_in: 3600 });
    }
    if (req.url === '/v2/checkout/orders') {
      const id = `PP${paypalOrders.size + 1}`;
      paypalOrders.set(id, body);
      return send(201, { id, status: 'CREATED' });
    }
    const m = req.url.match(/^\/v2\/checkout\/orders\/(\w+)\/capture$/);
    if (m) {
      if (declineNext) {
        declineNext = false;
        return send(422, { details: [{ issue: 'INSTRUMENT_DECLINED', description: 'declined' }] });
      }
      const order = paypalOrders.get(m[1]);
      const unit = order.purchase_units[0];
      return send(201, {
        id: m[1],
        status: 'COMPLETED',
        payer: { email_address: 'payer@example.com' },
        purchase_units: [{ payments: { captures: [{ id: `CAP-${m[1]}`, status: 'COMPLETED', custom_id: unit.custom_id, amount: unit.amount }] } }],
      });
    }
    if (req.url === '/shipments/') {
      assert.strictEqual(req.headers.authorization, 'ShippoToken shippo_test_abc');
      return send(201, {
        rates: [
          { object_id: 'r-pri', provider: 'USPS', servicelevel: { token: 'usps_priority', name: 'Priority Mail' }, amount: '12.40', currency: 'USD', estimated_days: 2 },
          { object_id: 'r-gnd', provider: 'USPS', servicelevel: { token: 'usps_ground_advantage', name: 'Ground Advantage' }, amount: '8.15', currency: 'USD', estimated_days: 5 },
          { object_id: 'r-gnd2', provider: 'USPS', servicelevel: { token: 'usps_ground_advantage', name: 'Ground Advantage' }, amount: '9.00', currency: 'USD', estimated_days: 5 },
          { object_id: 'r-ups', provider: 'UPS', servicelevel: { token: 'ups_ground', name: 'Ground' }, amount: '14.99', currency: 'USD', estimated_days: 4 },
        ],
      });
    }
    if (req.url === '/transactions/') {
      return send(201, { object_id: 't-1', status: 'SUCCESS', label_url: 'https://labels.example/t-1.pdf', tracking_number: '9400TEST', tracking_url_provider: 'https://tools.usps.com/t?9400TEST' });
    }
    send(404, { message: 'not found' });
  });
});

let app;
let server;
let base;
let cookie = '';
let ipN = 0;
const ip = () => `203.0.113.${++ipN}`;

before(async () => {
  fake.listen(0);
  await new Promise((r) => fake.once('listening', r));
  const fakeBase = `http://127.0.0.1:${fake.address().port}`;
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    ADMIN_PASSWORD_HASH: hashPassword(PASSWORD),
    PAYPAL_API_BASE: fakeBase,
    SHIPPO_API_BASE: fakeBase,
  });
  delete process.env.SMTP_HOST;
  delete process.env.TURNSTILE_SECRET_KEY;
  app = require('../server');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'CF-Connecting-IP': ip() },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
});
after(() => {
  server.close();
  fake.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function admin(method, url, body) {
  return fetch(base + url, {
    method,
    headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}
function shopPost(url, body) {
  return fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip() }, body: JSON.stringify(body) });
}

const buyer = { name: 'Pat Buyer', email: 'pat@example.com', street1: '1 Main St', city: 'Seattle', state: 'WA', zip: '98101' };
let product;

test('Buy now stays off until keys and a shipping size are set', async () => {
  const made = await admin('POST', '/api/admin/products', { name: 'Halo Kit', price: '100', status: 'active', stock: '3', description: 'Bright.' });
  assert.strictEqual(made.status, 201);
  product = (await made.json()).product;
  let html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.doesNotMatch(html, /id="checkout"/);
  assert.match(html, /Request to buy|request/i);

  const q = await shopPost('/api/shop/quote', { product: product.id, quantity: 1, ...buyer });
  assert.strictEqual(q.status, 503);

  // Secrets are never sent back to the editor, only the last 4.
  const bad = await admin('PUT', '/api/admin/settings', { shipFrom: { zip: '123' } });
  assert.strictEqual(bad.status, 400);
  const saved = await admin('PUT', '/api/admin/settings', {
    paypal: { clientId: 'client-123', secret: 'secret-456', mode: 'sandbox' },
    shippo: { key: 'shippo_test_abc' },
    shipFrom: { name: 'Gils Customs', street1: '2 Shop Rd', city: 'Tacoma', state: 'WA', zip: '98402' },
    tax: { WA: { rate: 10.25, shipping: true } },
  });
  assert.strictEqual(saved.status, 200);
  const s = (await saved.json()).settings;
  assert.strictEqual(s.paypal.secretSaved, '…-456');
  assert.ok(s.ready.paypal && s.ready.shippo);
  assert.doesNotMatch(JSON.stringify(s), /secret-456|shippo_test_abc/);
  assert.strictEqual(fs.statSync(path.join(dataDir, 'settings.json')).mode & 0o777, 0o600);

  // Saving without the secret keeps it.
  await admin('PUT', '/api/admin/settings', { paypal: { clientId: 'client-123', secret: '' } });
  const t = await (await admin('POST', '/api/admin/settings/test/paypal')).json();
  assert.ok(t.ok, t.message);

  // Still no weight / box: no checkout.
  html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.doesNotMatch(html, /id="checkout"/);

  const upd = await admin('PUT', `/api/admin/products/${product.id}`, { ...product, price: '100', weightOz: '24', boxLength: '12', boxWidth: '8', boxHeight: '6' });
  assert.strictEqual(upd.status, 200);
  product = (await upd.json()).product;
  assert.deepStrictEqual(product.box, { length: 12, width: 8, height: 6 });
  html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.match(html, /id="checkout"/);
  assert.match(html, /data-client-id="client-123"/);
});

test('settings and orders need the editor login', async () => {
  assert.strictEqual((await fetch(`${base}/api/admin/settings`)).status, 401);
  assert.strictEqual((await fetch(`${base}/api/admin/orders`)).status, 401);
});

let quote;
test('a quote prices shipping and per-state tax', async () => {
  const res = await shopPost('/api/shop/quote', { product: product.id, quantity: 2, ...buyer });
  assert.strictEqual(res.status, 200);
  quote = await res.json();
  // Cheapest first, one per service, duplicates dropped.
  assert.deepStrictEqual(
    quote.options.map((o) => [o.label, o.shippingCents]),
    [
      ['USPS Ground Advantage', 815],
      ['USPS Priority Mail', 1240],
      ['UPS Ground', 1499],
    ]
  );
  assert.strictEqual(quote.subtotalCents, 20000);
  const o = quote.options[0];
  assert.strictEqual(o.taxCents, Math.round((20000 + 815) * 0.1025));
  assert.strictEqual(o.totalCents, 20000 + 815 + o.taxCents);
  const ship = calls.filter((c) => c.url === '/shipments/').pop().body;
  assert.deepStrictEqual(ship.parcels[0], { length: '12', width: '8', height: '12', weight: '48', distance_unit: 'in', mass_unit: 'oz' });

  // No tax for states not in the table.
  const or = await (await shopPost('/api/shop/quote', { product: product.id, quantity: 1, ...buyer, state: 'OR', zip: '97201' })).json();
  assert.strictEqual(or.options[0].taxCents, 0);

  assert.strictEqual((await shopPost('/api/shop/quote', { product: product.id, quantity: 4, ...buyer })).status, 400, 'more than in stock');
  assert.strictEqual((await shopPost('/api/shop/quote', { product: product.id, quantity: 1, ...buyer, zip: 'abc' })).status, 400);
});

test('paying captures the PayPal order and records it', async () => {
  const o = quote.options[1];
  const made = await shopPost('/api/shop/paypal/order', { quote: quote.quote, option: o.id });
  assert.strictEqual(made.status, 200);
  const { id } = await made.json();
  const sent = paypalOrders.get(id).purchase_units[0];
  assert.strictEqual(sent.amount.value, (o.totalCents / 100).toFixed(2));
  assert.strictEqual(sent.amount.breakdown.shipping.value, '12.40');
  assert.strictEqual(sent.shipping.address.admin_area_1, 'WA');

  // A declined card can be retried.
  declineNext = true;
  const declined = await shopPost('/api/shop/paypal/capture', { id });
  assert.strictEqual(declined.status, 422);
  assert.strictEqual((await declined.json()).retry, true);

  const cap = await shopPost('/api/shop/paypal/capture', { id });
  assert.strictEqual(cap.status, 200);
  assert.strictEqual((await cap.json()).number, 1001);
  const keys = calls.filter((c) => c.url.endsWith('/capture')).map((c) => c.headers['paypal-request-id']);
  assert.strictEqual(new Set(keys).size, 2, 'each capture try has its own request id');

  // Doing it twice doesn't make a second order.
  assert.strictEqual((await (await shopPost('/api/shop/paypal/capture', { id })).json()).number, 1001);

  // Label bought in the background.
  let order;
  for (let i = 0; i < 50; i++) {
    order = (await (await admin('GET', '/api/admin/orders')).json()).orders[0];
    if (order.status === 'label') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.strictEqual(order.status, 'label');
  assert.strictEqual(order.label.tracking, '9400TEST');
  assert.strictEqual(order.totalCents, o.totalCents);
  assert.strictEqual(calls.filter((c) => c.url === '/transactions/').pop().body.rate, 'r-pri');

  // Stock went down by 2.
  const p = (await (await admin('GET', '/api/admin/products')).json()).products.find((x) => x.id === product.id);
  assert.strictEqual(p.stock, 1);

  const shipped = await admin('PUT', `/api/admin/orders/${order.id}`, { status: 'shipped' });
  assert.strictEqual((await shipped.json()).order.status, 'shipped');
  assert.strictEqual((await admin('PUT', `/api/admin/orders/${order.id}`, { status: 'nope' })).status, 400);
});

test('an unknown or expired quote is refused', async () => {
  assert.strictEqual((await shopPost('/api/shop/paypal/order', { quote: 'nope', option: '0' })).status, 410);
  assert.strictEqual((await shopPost('/api/shop/paypal/capture', { id: 'PP999' })).status, 410);
});
