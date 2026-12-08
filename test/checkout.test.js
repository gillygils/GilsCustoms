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
  assert.doesNotMatch(html, /id="add-to-cart"/);
  assert.match(html, /Request to buy|request/i);

  const q = await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 1 }], ...buyer });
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
  assert.doesNotMatch(html, /id="add-to-cart"/);

  const upd = await admin('PUT', `/api/admin/products/${product.id}`, { ...product, price: '100', weightOz: '24', boxLength: '12', boxWidth: '8', boxHeight: '6' });
  assert.strictEqual(upd.status, 200);
  product = (await upd.json()).product;
  assert.deepStrictEqual(product.box, { length: 12, width: 8, height: 6 });
  html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.match(html, /id="add-to-cart"/);
  assert.match(html, /data-max="3"/);

  // Sandbox = test mode: customers keep the request form and can't check out;
  // only the logged-in editor gets checkout.
  assert.match(html, /<form class="add-to-cart"[^>]*data-test-mode hidden/);
  assert.match(html, /id="buy-form"/);
  const publicCart = await (await shopPost('/api/shop/cart', { items: [] })).json();
  assert.strictEqual(publicCart.checkout, null);
  const myCart = await (await admin('POST', '/api/shop/cart', { items: [] })).json();
  assert.deepStrictEqual(myCart.checkout, { clientId: 'client-123', sandbox: true });
  assert.strictEqual((await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 1 }], ...buyer })).status, 503);
  const shopHtml = await (await fetch(`${base}/shop`)).text();
  assert.match(shopHtml, /Send a request on any item/);

  // Live: everyone gets the cart, and the request form goes away.
  await admin('PUT', '/api/admin/settings', { paypal: { mode: 'live' } });
  html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.doesNotMatch(html, /data-test-mode/);
  assert.doesNotMatch(html, /id="buy-form"/, 'no request form once the cart is on');
  assert.match(html, /Questions about this item\?/);
  assert.match(await (await fetch(`${base}/shop`)).text(), /Add what you like to your cart/);
});

test('settings and orders need the editor login', async () => {
  assert.strictEqual((await fetch(`${base}/api/admin/settings`)).status, 401);
  assert.strictEqual((await fetch(`${base}/api/admin/orders`)).status, 401);
});

let quote;
test('a quote prices shipping and per-state tax', async () => {
  const res = await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 2 }], ...buyer });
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
  const or = await (await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 1 }], ...buyer, state: 'OR', zip: '97201' })).json();
  assert.strictEqual(or.options[0].taxCents, 0);

  assert.strictEqual((await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 4 }], ...buyer })).status, 409, 'more than in stock');
  assert.strictEqual((await shopPost('/api/shop/quote', { items: [], ...buyer })).status, 409, 'empty cart');
  assert.strictEqual((await shopPost('/api/shop/quote', { items: [{ product: product.id, quantity: 1 }], ...buyer, zip: 'abc' })).status, 400);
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
  const confirmed = await cap.json();
  assert.strictEqual(confirmed.number, 1001);
  assert.strictEqual(confirmed.email, 'pat@example.com');
  assert.strictEqual(confirmed.order.totalCents, o.totalCents);
  assert.strictEqual(confirmed.order.paypal, undefined);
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
  // No SMTP in tests: the missed receipt is recorded, and resending says why.
  for (let i = 0; i < 50 && !order.receipt; i++) {
    await new Promise((r) => setTimeout(r, 20));
    order = (await (await admin('GET', '/api/admin/orders')).json()).orders[0];
  }
  assert.match(order.receipt.error, /SMTP/);
  const resend = await admin('POST', `/api/admin/orders/${order.id}/receipt`);
  assert.strictEqual(resend.status, 502);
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

// ---- Cart with several items, and customer accounts -------------------------

const codesSeen = [];
const realWarn = console.warn;
console.warn = (...args) => {
  const m = String(args[0]).match(/sign-in code for (\S+) is (\d{6})/);
  if (m) codesSeen.push({ email: m[1], code: m[2] });
  else realWarn(...args);
};

function accountApi(method, url, body, jar = {}) {
  return fetch(base + url, {
    method,
    headers: {
      Origin: base,
      'CF-Connecting-IP': ip(),
      ...(jar.cookie ? { Cookie: jar.cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function signIn(email) {
  assert.strictEqual((await accountApi('POST', '/api/account/code', { email })).status, 200);
  const { code } = codesSeen.filter((c) => c.email === email).pop();
  const res = await accountApi('POST', '/api/account/verify', { email, code });
  assert.strictEqual(res.status, 200);
  return { cookie: res.headers.get('set-cookie').split(';')[0] };
}

test('the cart and account pages load', async () => {
  for (const url of ['/cart', '/account']) {
    const res = await fetch(base + url);
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /noindex/);
  }
});

test('signing in needs the emailed code', async () => {
  const email = 'pat@example.com';
  // Cross-site posts are refused.
  const cross = await fetch(`${base}/api/account/code`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ email }) });
  assert.strictEqual(cross.status, 403);
  assert.deepStrictEqual(await (await accountApi('GET', '/api/account')).json(), { ok: true, signedIn: false });

  await accountApi('POST', '/api/account/code', { email });
  const wrong = await accountApi('POST', '/api/account/verify', { email, code: '000000' === codesSeen.at(-1).code ? '111111' : '000000' });
  assert.strictEqual(wrong.status, 400);
  assert.strictEqual(wrong.headers.get('set-cookie'), null);

  const jar = await signIn(email);
  const me = await (await accountApi('GET', '/api/account', null, jar)).json();
  assert.strictEqual(me.signedIn, true);
  assert.strictEqual(me.profile.email, email);
  // The guest order made earlier with this email shows up.
  assert.deepStrictEqual(
    me.orders.map((o) => [o.number, o.status, o.tracking.number]),
    [[1001, 'Shipped', '9400TEST']]
  );
  assert.strictEqual(me.orders[0].items[0].name, 'Halo Kit');
  assert.strictEqual(me.orders[0].paypal, undefined, 'no PayPal details for customers');

  // A tampered cookie is ignored.
  const forged = await (await accountApi('GET', '/api/account', null, { cookie: jar.cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) })).json();
  assert.strictEqual(forged.signedIn, false);

  // Another customer sees none of Pat's orders.
  const other = await signIn('sam@example.com');
  assert.deepStrictEqual((await (await accountApi('GET', '/api/account', null, other)).json()).orders, []);

  // Receipt PDF: Pat can download it, Sam and signed-out visitors can't.
  const pdf = await accountApi('GET', '/api/account/orders/1001/receipt.pdf', null, jar);
  assert.strictEqual(pdf.status, 200);
  assert.strictEqual(pdf.headers.get('content-type'), 'application/pdf');
  assert.strictEqual(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  assert.strictEqual((await accountApi('GET', '/api/account/orders/1001/receipt.pdf', null, other)).status, 404);
  assert.strictEqual((await accountApi('GET', '/api/account/orders/1001/receipt.pdf')).status, 401);
  const orderId = (await (await admin('GET', '/api/admin/orders')).json()).orders[0].id;
  const adminPdf = await admin('GET', `/api/admin/orders/${orderId}/receipt.pdf`);
  assert.strictEqual(adminPdf.headers.get('content-type'), 'application/pdf');
  assert.strictEqual((await fetch(`${base}/api/admin/orders/${orderId}/receipt.pdf`)).status, 401);
});

test('a signed-in cart checkout with two items saves the address for next time', async () => {
  const made = await admin('POST', '/api/admin/products', { name: 'Switchback DRL', price: '45.50', status: 'active', description: 'Amber.', weightOz: '8', boxLength: '6', boxWidth: '4', boxHeight: '2' });
  const drl = (await made.json()).product;
  const jar = await signIn('lee@example.com');

  const info = await (await accountApi('POST', '/api/shop/cart', { items: [{ product: drl.id, quantity: 2 }, { product: 'gone', quantity: 1 }] }, jar)).json();
  assert.strictEqual(info.lines[0].name, 'Switchback DRL');
  assert.strictEqual(info.lines[1].gone, true);
  assert.deepStrictEqual(info.checkout, { clientId: 'client-123', sandbox: false });
  assert.strictEqual(info.profile.email, 'lee@example.com');

  const qRes = await accountApi(
    'POST',
    '/api/shop/quote',
    { items: [{ product: drl.id, quantity: 2 }, { product: product.id, quantity: 1 }], ...buyer, name: 'Lee', email: 'lee@example.com', state: 'OR', zip: '97201' },
    jar
  );
  assert.strictEqual(qRes.status, 200);
  const q = await qRes.json();
  assert.strictEqual(q.subtotalCents, 4550 * 2 + 10000);
  const parcel = calls.filter((c) => c.url === '/shipments/').pop().body.parcels[0];
  assert.deepStrictEqual([parcel.length, parcel.width, parcel.height, parcel.weight], ['12', '8', '10', '40']);

  const { id } = await (await shopPost('/api/shop/paypal/order', { quote: q.quote, option: q.options[0].id })).json();
  assert.match(paypalOrders.get(id).purchase_units[0].description, /Switchback DRL x2, Halo Kit/);
  const cap = await (await shopPost('/api/shop/paypal/capture', { id })).json();
  assert.strictEqual(cap.number, 1002);

  const me = await (await accountApi('GET', '/api/account', null, jar)).json();
  assert.strictEqual(me.orders[0].number, 1002);
  assert.strictEqual(me.orders[0].items.length, 2);
  assert.strictEqual(me.profile.name, 'Lee');
  assert.strictEqual(me.profile.address.city, 'Seattle');
  assert.strictEqual(me.profile.address.state, 'OR');

  // Halo Kit stock went from 1 to 0, so it's sold out now.
  const products = (await (await admin('GET', '/api/admin/products')).json()).products;
  assert.strictEqual(products.find((x) => x.id === product.id).stock, 0);

  // Signing out everywhere ends the session.
  await accountApi('POST', '/api/account/logout', { everywhere: true }, jar);
  assert.strictEqual((await (await accountApi('GET', '/api/account', null, jar)).json()).signedIn, false);
});

// ---- Product options ---------------------------------------------------------

test('options: each has its own price, stock and box; the cart and orders keep which one', async () => {
  const made = await admin('POST', '/api/admin/products', {
    name: 'MT-7 RGB DRL Boards',
    price: '',
    status: 'active',
    description: 'RGB boards.',
    weightOz: '6',
    boxLength: '8',
    boxWidth: '6',
    boxHeight: '2',
    variants: [
      { name: 'Board only', price: '75.99', stock: '2' },
      { name: 'Board + controller', price: '119.99', stock: '' },
      { name: 'Fully built light', price: '349', stock: '1', weightOz: '40', boxLength: '14', boxWidth: '10', boxHeight: '8' },
      { name: '', price: '' }, // blank row ignored
    ],
  });
  assert.strictEqual(made.status, 201);
  const p = (await made.json()).product;
  assert.strictEqual(p.variants.length, 3);
  assert.strictEqual(p.priceCents, 7599, 'product price is the lowest option');
  const [board, combo, built] = p.variants;
  assert.match(board.id, /^v_[a-f0-9]{8}$/);

  // Saving again keeps the option ids.
  const again = await (await admin('PUT', `/api/admin/products/${p.id}`, { ...p, price: '', weightOz: '6', boxLength: '8', boxWidth: '6', boxHeight: '2', variants: p.variants.map((v) => ({ ...v, price: (v.priceCents / 100).toFixed(2), ...(v.box ? { boxLength: v.box.length, boxWidth: v.box.width, boxHeight: v.box.height } : {}) })) })).json();
  assert.deepStrictEqual(
    again.product.variants.map((v) => v.id),
    [board.id, combo.id, built.id]
  );

  // Missing option name/price is refused.
  assert.strictEqual((await admin('PUT', `/api/admin/products/${p.id}`, { ...p, variants: [{ name: 'X', price: 'abc' }] })).status, 400);

  const html = await (await fetch(`${base}/shop/${p.slug}`)).text();
  assert.match(html, /id="variant-picker"/);
  assert.match(html, /Board \+ controller/);
  assert.match(html, /name="variant" value="v_[a-f0-9]{8}"[^>]*data-price="\$75\.99"[^>]*checked/);
  const shopHtml = await (await fetch(`${base}/shop`)).text();
  assert.match(shopHtml, /From \$75\.99/);

  // A product with options needs one picked.
  assert.strictEqual((await shopPost('/api/shop/quote', { items: [{ product: p.id, quantity: 1 }], ...buyer, state: 'OR', zip: '97201' })).status, 409);
  // Only 2 boards in stock.
  assert.strictEqual((await shopPost('/api/shop/quote', { items: [{ product: p.id, variant: board.id, quantity: 3 }], ...buyer, state: 'OR', zip: '97201' })).status, 409);

  const info = await (await shopPost('/api/shop/cart', { items: [{ product: p.id, variant: built.id, quantity: 1 }] })).json();
  assert.strictEqual(info.lines[0].option, 'Fully built light');
  assert.strictEqual(info.lines[0].priceCents, 34900);
  assert.strictEqual(info.lines[0].maxQty, 1);

  const q = await (
    await shopPost('/api/shop/quote', {
      items: [
        { product: p.id, variant: board.id, quantity: 2 },
        { product: p.id, variant: built.id, quantity: 1 },
      ],
      ...buyer,
      state: 'OR',
      zip: '97201',
    })
  ).json();
  assert.strictEqual(q.subtotalCents, 7599 * 2 + 34900);
  // The built light's own box is used; boards use the product's.
  const parcel = calls.filter((c) => c.url === '/shipments/').pop().body.parcels[0];
  assert.deepStrictEqual([parcel.length, parcel.width, parcel.height, parcel.weight], ['14', '10', '12', '52']);

  const { id } = await (await shopPost('/api/shop/paypal/order', { quote: q.quote, option: q.options[0].id })).json();
  const cap = await (await shopPost('/api/shop/paypal/capture', { id })).json();
  assert.deepStrictEqual(
    cap.order.items.map((i) => [i.name, i.qty, i.priceCents]),
    [
      ['MT-7 RGB DRL Boards (Board only)', 2, 7599],
      ['MT-7 RGB DRL Boards (Fully built light)', 1, 34900],
    ]
  );

  // Stock went down per option; the built light is now sold out but the rest isn't.
  const after = (await (await admin('GET', '/api/admin/products')).json()).products.find((x) => x.id === p.id);
  assert.deepStrictEqual(
    after.variants.map((v) => v.stock),
    [0, null, 0]
  );
  const page = await (await fetch(`${base}/shop/${p.slug}`)).text();
  assert.match(page, /class="variant is-out"/);
  assert.match(page, /value="v_[a-f0-9]{8}"[^>]*data-price="\$119\.99"[^>]*checked/, 'first option still in stock is picked');
  assert.doesNotMatch(page, /product-badge inline">Sold out/);
});

// ---- Reviews on product pages ------------------------------------------------

test('item reviews: verified purchase badge, approval, and stars on the shop', async () => {
  const send = (fields) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ rating: '5', name: 'Pat B.', email: 'pat@example.com', text: 'Super bright halos, easy install on my truck.', consent: 'yes', started_at: '0', ...fields })) fd.append(k, v);
    return fetch(`${base}/api/reviews`, { method: 'POST', body: fd, headers: { Accept: 'application/json', 'CF-Connecting-IP': ip() } });
  };
  let html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.match(html, /id="reviews"/);
  assert.match(html, /No reviews yet/);
  assert.match(html, /name="product" value="[^"]+"/);

  // Pat bought the Halo Kit (order 1001); Robin didn't.
  const sent = await send({ product: product.id });
  assert.strictEqual(sent.status, 200);
  assert.match((await sent.json()).message, /item page/);
  assert.strictEqual((await send({ product: product.id, name: 'Robin', email: 'robin@example.com', rating: '3', text: 'Looks good but took a while to arrive.' })).status, 200);
  assert.strictEqual((await send({ product: 'nope' })).status, 404);

  const all = (await (await admin('GET', '/api/admin/reviews')).json()).reviews;
  const pat = all.find((r) => r.email === 'pat@example.com');
  const robin = all.find((r) => r.email === 'robin@example.com');
  assert.strictEqual(pat.product, product.id);
  assert.strictEqual(pat.verified, true);
  assert.strictEqual(robin.verified, false);
  assert.doesNotMatch(await (await fetch(`${base}/shop/${product.slug}`)).text(), /Super bright halos/, 'waits for approval');

  for (const r of [pat, robin]) await admin('PUT', `/api/admin/reviews/${r.id}`, { ...r, status: 'published', photos: [] });
  html = await (await fetch(`${base}/shop/${product.slug}`)).text();
  assert.match(html, /Super bright halos/);
  assert.match(html, /Verified purchase/);
  assert.strictEqual((html.match(/Verified purchase<\/span>/g) || []).length, 1);
  assert.match(html, /<strong>4\.0<\/strong> out of 5 &middot; 2 reviews/);
  assert.match(html, /"aggregateRating":\{"@type":"AggregateRating","ratingValue":"4\.0","reviewCount":2\}/);
  assert.doesNotMatch(html, /pat@example\.com/);

  // Editing in the editor keeps the badge.
  const kept = await (await admin('PUT', `/api/admin/reviews/${pat.id}`, { ...pat, status: 'published', photos: [], verified: undefined })).json();
  assert.strictEqual(kept.review.verified, true);

  assert.match(await (await fetch(`${base}/shop`)).text(), /class="card-rating"[\s\S]*4\.0 \(2\)/);
  assert.doesNotMatch(await (await fetch(`${base}/reviews`)).text(), /Super bright halos/, 'item reviews stay on the item page');
});
