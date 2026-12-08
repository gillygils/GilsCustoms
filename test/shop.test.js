'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { hashPassword } = require('../lib/admin-auth');

const PASSWORD = 'correct horse battery staple';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-shop-'));
Object.assign(process.env, { DATA_DIR: dataDir, ADMIN_PASSWORD_HASH: hashPassword(PASSWORD) });
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const app = require('../server');
let server;
let base;
let cookie = '';
let ipN = 0;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const ip = () => `198.51.100.${++ipN}`;

function login(password, extra = {}) {
  return fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'CF-Connecting-IP': extra.ip || ip(), ...extra.headers },
    body: new URLSearchParams({ password }),
  });
}

function adminApi(method, url, body, headers = {}) {
  const isForm = body instanceof FormData;
  return fetch(base + url, {
    method,
    headers: {
      Cookie: cookie,
      Origin: base,
      'X-GC-Admin': '1',
      ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
}

async function photo(w = 2400, h = 1600) {
  const buf = await sharp({ create: { width: w, height: h, channels: 3, background: '#2ccbff' } }).jpeg().toBuffer();
  return new Blob([buf], { type: 'image/jpeg' });
}

function buy(fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ name: 'Buyer', email: 'buyer@example.com', quantity: '1', started_at: '0', ...fields })) fd.append(k, v);
  return fetch(`${base}/api/shop/request`, { method: 'POST', body: fd, headers: { Accept: 'application/json', 'CF-Connecting-IP': ip() } });
}

let kit;

test('the editor is locked without logging in', async () => {
  const page = await fetch(`${base}/admin`);
  assert.strictEqual(page.status, 200);
  assert.match(page.headers.get('cache-control'), /no-store/);
  assert.match(page.headers.get('x-robots-tag'), /noindex/);
  const html = await page.text();
  assert.match(html, /name="password"/);
  assert.doesNotMatch(html, /product-form/, 'the editor itself is not sent');
  assert.strictEqual((await fetch(`${base}/admin/admin.js`)).status, 404);
  assert.strictEqual((await fetch(`${base}/api/admin/products`)).status, 401);
});

test('wrong passwords are refused and rate limited', async () => {
  const attacker = ip();
  for (let i = 0; i < 5; i++) {
    const res = await login('wrong', { ip: attacker });
    assert.strictEqual(res.status, 401);
    assert.match(await res.text(), /Wrong password/);
  }
  const sixth = await login(PASSWORD, { ip: attacker });
  assert.strictEqual(sixth.status, 429, 'even the right password waits once locked out');
});

test('logins from another site are refused', async () => {
  const res = await login(PASSWORD, { headers: { Origin: 'https://evil.example' } });
  assert.strictEqual(res.status, 403);
});

test('the right password logs in with a secure session cookie', async () => {
  const res = await login(PASSWORD);
  assert.strictEqual(res.status, 303);
  assert.strictEqual(res.headers.get('location'), '/admin');
  const set = res.headers.get('set-cookie');
  assert.match(set, /HttpOnly/i);
  assert.match(set, /SameSite=Strict/i);
  cookie = set.split(';')[0];
  const page = await (await fetch(`${base}/admin`, { headers: { Cookie: cookie } })).text();
  assert.match(page, /id="product-form"/);
  assert.strictEqual((await fetch(`${base}/admin/admin.js`, { headers: { Cookie: cookie } })).status, 200);

  const tampered = cookie.slice(0, -3) + 'abc';
  assert.strictEqual((await fetch(`${base}/api/admin/products`, { headers: { Cookie: tampered } })).status, 401);
});

test('editor changes need the editor header and this site as origin', async () => {
  let res = await adminApi('POST', '/api/admin/products', { name: 'x', price: '1' }, { 'X-GC-Admin': '' });
  assert.strictEqual(res.status, 403);
  res = await adminApi('POST', '/api/admin/products', { name: 'x', price: '1' }, { Origin: 'https://evil.example' });
  assert.strictEqual(res.status, 403);
});

test('creates a product and checks its fields', async () => {
  let res = await adminApi('POST', '/api/admin/products', { name: '', price: 'abc' });
  assert.strictEqual(res.status, 400);
  res = await adminApi('POST', '/api/admin/products', {
    name: '<script>alert(1)</script> Sequential Kit',
    price: '$1,049.99',
    category: 'DIY kits',
    status: 'active',
    stock: '2',
    description: 'Line one\nline two\n\n<b>Second</b> paragraph',
  });
  assert.strictEqual(res.status, 201);
  kit = (await res.json()).product;
  assert.strictEqual(kit.priceCents, 104999);
  assert.strictEqual(kit.stock, 2);
  assert.strictEqual(kit.slug, 'scriptalert1script-sequential-kit', 'punctuation is dropped from the address');
});

test('uploads photos, resized to WebP with metadata stripped', async () => {
  const fd = new FormData();
  fd.append('images', await photo(), 'one.jpg');
  fd.append('images', await photo(800, 800), 'two.jpg');
  const res = await adminApi('POST', `/api/admin/products/${kit.id}/images`, fd);
  assert.strictEqual(res.status, 200);
  kit = (await res.json()).product;
  assert.strictEqual(kit.images.length, 2);
  assert.strictEqual(kit.images[0].w, 1600, 'big photos are scaled down');
  const img = await fetch(base + kit.images[0].url);
  assert.strictEqual(img.status, 200);
  assert.match(img.headers.get('content-type'), /image\/webp/);
  assert.match(img.headers.get('cache-control'), /immutable/);

  const bad = new FormData();
  bad.append('images', new Blob(['not an image'], { type: 'image/png' }), 'x.png');
  assert.strictEqual((await adminApi('POST', `/api/admin/products/${kit.id}/images`, bad)).status, 400);
});

test('shows the product on the shop, safely escaped', async () => {
  const shop = await fetch(`${base}/shop`);
  assert.match(shop.headers.get('cache-control'), /s-maxage=60/);
  const list = await shop.text();
  assert.match(list, /\$1,049\.99/);
  assert.doesNotMatch(list, /<script>alert/);
  assert.match(list, /&lt;script&gt;alert\(1\)&lt;\/script&gt; Sequential Kit/);
  assert.match(list, /<a href="\/shop" aria-current="page">Shop<\/a>/);

  const page = await (await fetch(`${base}/shop/${kit.slug}`)).text();
  assert.match(page, /id="buy-form"/);
  assert.match(page, /<p>Line one<br>line two<\/p>/);
  assert.match(page, /&lt;b&gt;Second&lt;\/b&gt; paragraph/);
  assert.match(page, /max="2"/, 'quantity is capped at the stock');
  const ld = [...page.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => m[1]).find((j) => j.includes('"Product"'));
  assert.doesNotMatch(ld, /<\/script>|<script/);
  assert.strictEqual(JSON.parse(ld).offers.price, '1049.99');
});

test('request to buy checks the item and quantity, then saves it', async () => {
  assert.strictEqual((await buy({ product: kit.id, quantity: '3' })).status, 400);
  assert.strictEqual((await buy({ product: 'p_nope' })).status, 404);
  const res = await buy({ product: kit.id, quantity: '2', message: 'Ship to 90210' });
  assert.strictEqual(res.status, 200);
  const saved = fs.readFileSync(path.join(dataDir, 'shop', 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(saved.at(-1).product.name, kit.name);
  assert.strictEqual(saved.at(-1).quantity, 2);
});

test('sold out and hidden products behave correctly', async () => {
  let res = await adminApi('PUT', `/api/admin/products/${kit.id}`, { ...kit, price: '1049.99', status: 'sold-out', images: kit.images.map((i) => i.file) });
  assert.strictEqual(res.status, 200);
  assert.doesNotMatch(await (await fetch(`${base}/shop/${kit.slug}`)).text(), /id="buy-form"/);
  assert.strictEqual((await buy({ product: kit.id })).status, 409);

  res = await adminApi('PUT', `/api/admin/products/${kit.id}`, { ...kit, price: '1049.99', status: 'hidden', images: kit.images.map((i) => i.file) });
  assert.strictEqual(res.status, 200);
  assert.doesNotMatch(await (await fetch(`${base}/shop`)).text(), /Sequential Kit/);
  assert.strictEqual((await fetch(`${base}/shop/${kit.slug}`)).status, 404);
});

test('reordering and removing photos deletes the removed files', async () => {
  const [first, second] = kit.images;
  const res = await adminApi('PUT', `/api/admin/products/${kit.id}`, { ...kit, price: '1049.99', images: [second.file] });
  kit = (await res.json()).product;
  assert.deepStrictEqual(kit.images.map((i) => i.file), [second.file]);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(path.join(dataDir, 'shop', 'images', first.file)));
  assert.ok(!fs.existsSync(path.join(dataDir, 'shop', 'images', first.thumb)));
});

test('deleting a product removes it and its photos', async () => {
  const res = await adminApi('DELETE', `/api/admin/products/${kit.id}`);
  assert.strictEqual(res.status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'shop', 'images')), []);
  assert.match(await (await fetch(`${base}/shop`)).text(), /New items coming soon/);
});

test('logging out ends the session', async () => {
  const res = await fetch(`${base}/admin/logout`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: base } });
  assert.strictEqual(res.status, 303);
  assert.match(res.headers.get('set-cookie'), /gc_admin=;/);
});
