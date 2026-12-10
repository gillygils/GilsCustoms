'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-test-'));
process.env.DATA_DIR = dataDir;
delete process.env.SMTP_HOST;

const app = require('../server');

let server;
let base;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function form(fields) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

function post(fields, ip, accept = 'application/json') {
  return fetch(`${base}/api/contact`, {
    method: 'POST',
    body: fields instanceof FormData ? fields : form(fields),
    headers: { Accept: accept, 'X-Forwarded-For': ip },
    redirect: 'manual',
  });
}

const valid = {
  name: 'Test Person',
  email: 'test@example.com',
  year: '2015',
  vehicle: 'Ford F-150',
  service: 'tl-retrofit',
  ack: 'yes',
  message: 'I want sequential turn signals.',
  started_at: '0',
};

function submissions() {
  const file = path.join(dataDir, 'submissions.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('serves the main pages', async () => {
  for (const p of ['/', '/service', '/faq', '/contact-us', '/pricing', '/thanks']) {
    const res = await fetch(base + p);
    assert.strictEqual(res.status, 200, p);
  }
  assert.strictEqual((await fetch(`${base}/does-not-exist`)).status, 404);
});

test('redirects old Wix URLs', async () => {
  const res = await fetch(`${base}/category/shop`, { redirect: 'manual' });
  assert.strictEqual(res.status, 301);
  assert.strictEqual(res.headers.get('location'), '/shop');
});

test('accepts a valid submission and saves it', async () => {
  const res = await post(valid, '10.0.0.1');
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).ok, true);
  const last = submissions().at(-1);
  assert.strictEqual(last.email, 'test@example.com');
  assert.strictEqual(last.year, '2015');
  assert.strictEqual(last.vehicle, 'Ford F-150');
});

test('redirects to /thanks for non-JS form posts', async () => {
  const res = await post(valid, '10.0.0.2', 'text/html');
  assert.strictEqual(res.status, 303);
  assert.strictEqual(res.headers.get('location'), '/thanks');
});

test('rejects missing or invalid fields', async () => {
  let res = await post({ ...valid, email: 'not-an-email' }, '10.0.0.3');
  assert.strictEqual(res.status, 400);
  res = await post({ ...valid, message: '   ' }, '10.0.0.3');
  assert.strictEqual(res.status, 400);
  res = await post({ ...valid, name: '' }, '10.0.0.3');
  assert.strictEqual(res.status, 400);
});

test('requires a sensible vehicle year', async () => {
  const bad = ['', '15', '20155', 'abcd', '1850', String(new Date().getFullYear() + 5)];
  for (const [i, year] of bad.entries()) {
    const res = await post({ ...valid, year }, `10.0.1.${i}`);
    assert.strictEqual(res.status, 400, `year "${year}" should be rejected`);
    assert.match((await res.json()).message, /year/);
  }
  const { year, ...noYear } = valid;
  assert.strictEqual((await post(noYear, '10.0.0.8')).status, 400);
  assert.strictEqual((await post({ ...valid, year: '1967' }, '10.0.0.8')).status, 200);
});

test('requires a known service and the pricing checkbox', async () => {
  let res = await post({ ...valid, service: '' }, '10.0.2.1');
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).message, /looking for/);
  res = await post({ ...valid, service: 'Custom headlight build' }, '10.0.2.2');
  assert.strictEqual(res.status, 400, 'old free-text values are rejected');
  const { ack, ...noAck } = valid;
  res = await post(noAck, '10.0.2.3');
  assert.strictEqual(res.status, 400);
  assert.match((await res.json()).message, /pricing/);
  res = await post({ ...valid, service: 'hl-redesign' }, '10.0.2.4');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(submissions().at(-1).service, 'hl-redesign');
  for (const [service, ip] of [['moto', '10.0.2.5'], ['offroad', '10.0.2.6'], ['full-redesign', '10.0.2.7']]) {
    assert.strictEqual((await post({ ...valid, service }, ip)).status, 200, service);
    assert.strictEqual(submissions().at(-1).service, service);
  }
});

test('contact forms continue to /pricing, which holds the real send form', async () => {
  for (const page of ['/', '/contact-us']) {
    const html = await (await fetch(base + page)).text();
    assert.match(html, /<form class="form-card" action="\/pricing" method="post" data-request-form>/, page);
    assert.match(html, /<select id="[ch]-service" name="service" required data-service-select/, page);
    assert.match(html, /\/js\/pricing\.js\?v=[0-9a-f]{10}"/, page);
  }
  const pricing = await (await fetch(`${base}/pricing`)).text();
  assert.match(pricing, /<form class="form-card" id="send-form" action="\/api\/contact"[^>]*data-contact-form>/);
  assert.match(pricing, /name="ack" type="checkbox" value="yes" required/);
  const tiers = ['hl-retrofit', 'hl-plus', 'hl-redesign', 'tl-retrofit', 'tl-redesign', 'fog-retrofit', 'fog-custom', 'full-redesign', 'moto', 'offroad'];
  for (const tier of tiers) {
    assert.match(pricing, new RegExp(`data-tier="${tier}"`), tier);
  }
  // Every choice is offered on all three forms and known to the browser script.
  const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pricing.js'), 'utf8');
  for (const page of ['/', '/contact-us', '/pricing']) {
    const html = await (await fetch(base + page)).text();
    for (const tier of [...tiers, 'other', 'unsure']) assert.match(html, new RegExp(`<option value="${tier}">`), `${tier} on ${page}`);
  }
  for (const tier of ['full-redesign', 'moto', 'offroad']) assert.match(script, new RegExp(`'?${tier}'?: \\{ name:`), tier);
  assert.match(pricing, /<span>Flat<\/span><strong>\$550<\/strong>/);
  assert.match(pricing, /<span>From<\/span><strong>\$4,000<\/strong>/);
  const noJs = await fetch(`${base}/pricing`, { method: 'POST', redirect: 'manual' });
  assert.strictEqual(noJs.status, 303);
  assert.strictEqual(noJs.headers.get('location'), '/pricing#send');
});

test('silently drops honeypot and too-fast submissions', async () => {
  const before = submissions().length;
  let res = await post({ ...valid, website: 'http://spam.example' }, '10.0.0.4');
  assert.strictEqual(res.status, 200);
  res = await post({ ...valid, started_at: String(Date.now()) }, '10.0.0.4');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(submissions().length, before);
});

test('saves attached photos', async () => {
  const fd = form(valid);
  fd.append('photos', new Blob([Buffer.from([0xff, 0xd8, 0xff])], { type: 'image/jpeg' }), 'my car.jpg');
  const res = await post(fd, '10.0.0.5');
  assert.strictEqual(res.status, 200);
  const last = submissions().at(-1);
  assert.deepStrictEqual(last.photos, ['1-my_car.jpg']);
  assert.ok(fs.existsSync(path.join(dataDir, 'uploads', last.id, '1-my_car.jpg')));
});

test('rate limits repeated submissions from one IP', async () => {
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push((await post(valid, '10.0.0.6')).status);
  assert.deepStrictEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.strictEqual(statuses[5], 429);
});

test('pages link versioned CSS/JS and allow edge caching', async () => {
  assert.match((await fetch(`${base}/faq`)).headers.get('cache-control'), /s-maxage=3600/);
  const res = await fetch(`${base}/`);
  assert.match(res.headers.get('cache-control'), /s-maxage=300/, 'home page shows featured reviews, so it is kept 5 minutes');
  const html = await res.text();
  assert.doesNotMatch(html, /FEATURED_REVIEWS/, 'the placeholder never reaches visitors');
  const css = html.match(/\/css\/style\.css\?v=([0-9a-f]{10})"/);
  assert.ok(css, 'style.css should carry a version');
  assert.match(html, new RegExp(`/js/main\\.js\\?v=${css[1]}"`));

  const asset = await fetch(`${base}/css/style.css?v=${css[1]}`);
  assert.strictEqual(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const unversioned = await fetch(`${base}/css/style.css`);
  assert.strictEqual(unversioned.headers.get('cache-control'), 'public, max-age=3600');
});

test('caches fonts and images', async () => {
  const font = await fetch(`${base}/fonts/sora-latin.woff2`);
  assert.strictEqual(font.status, 200);
  assert.strictEqual(font.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const img = await fetch(`${base}/img/logo.webp`);
  assert.strictEqual(img.status, 200);
  assert.strictEqual(img.headers.get('cache-control'), 'public, max-age=2592000');
});

test('redirects .html URLs to clean ones and serves the 404 page', async () => {
  let res = await fetch(`${base}/faq.html`, { redirect: 'manual' });
  assert.strictEqual(res.headers.get('location'), '/faq');
  res = await fetch(`${base}/index.html`, { redirect: 'manual' });
  assert.strictEqual(res.headers.get('location'), '/');
  res = await fetch(`${base}/nope`);
  assert.strictEqual(res.status, 404);
  assert.match(await res.text(), /Page not found/);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
});
