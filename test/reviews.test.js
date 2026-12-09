'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');
const { hashPassword } = require('../lib/admin-auth');

const PASSWORD = 'reviews test password';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-reviews-'));
Object.assign(process.env, { DATA_DIR: dataDir, ADMIN_PASSWORD_HASH: hashPassword(PASSWORD) });
delete process.env.SMTP_HOST;
delete process.env.TURNSTILE_SECRET_KEY;

const app = require('../server');
let server;
let base;
let cookie = '';
let ipN = 0;
const ip = () => `203.0.113.${++ipN}`;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function submit(fields, photo = false) {
  const fd = new FormData();
  const all = {
    name: 'Jordan S.',
    email: 'jordan@example.com',
    vehicle: '2003 VW Golf GTI',
    service: 'Headlight redesign',
    rating: '5',
    text: 'Incredible work <script>alert(1)</script>, the lights look factory and brighter.',
    consent: 'yes',
    started_at: '0',
    ...fields,
  };
  for (const [k, v] of Object.entries(all)) if (v !== undefined) fd.append(k, v);
  if (photo) {
    const buf = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#ff4400' } }).jpeg().toBuffer();
    fd.append('photos', new Blob([buf], { type: 'image/jpeg' }), 'lights.jpg');
  }
  return fetch(`${base}/api/reviews`, { method: 'POST', body: fd, headers: { Accept: 'application/json', 'CF-Connecting-IP': ip() } });
}

function adminApi(method, url, body) {
  return fetch(base + url, {
    method,
    headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}

let review;

test('the reviews page starts empty, with no made-up reviews', async () => {
  const res = await fetch(`${base}/reviews`);
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('cache-control'), /s-maxage=60/);
  const html = await res.text();
  assert.match(html, /Reviews are on the way/);
  assert.doesNotMatch(html, /class="review-card/);
  assert.match(html, /id="review-form"/);
  assert.match(html, /<a href="\/reviews" aria-current="page">Reviews<\/a>/);
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /What customers say/, 'no home page section without reviews');
});

test('checks a submitted review before saving it', async () => {
  assert.strictEqual((await submit({ consent: undefined })).status, 400);
  assert.strictEqual((await submit({ text: 'Too short' })).status, 400);
  assert.strictEqual((await submit({ rating: '0' })).status, 400);
  assert.strictEqual((await submit({ email: 'nope' })).status, 400);
});

test('a submitted review waits for approval', async () => {
  const res = await submit({}, true);
  assert.strictEqual(res.status, 200);
  assert.match((await res.json()).message, /approved/);
  assert.doesNotMatch(await (await fetch(`${base}/reviews`)).text(), /Incredible work/, 'not shown before approval');
});

test('the editor sees it, with the photo and private email', async () => {
  assert.strictEqual((await fetch(`${base}/api/admin/reviews`)).status, 401);
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ password: PASSWORD, next: '#reviews' }),
  });
  assert.strictEqual(login.headers.get('location'), '/admin#reviews', 'returns to the Reviews tab after logging in');
  cookie = login.headers.get('set-cookie').split(';')[0];
  const data = await (await adminApi('GET', '/api/admin/reviews')).json();
  assert.strictEqual(data.reviews.length, 1);
  review = data.reviews[0];
  assert.strictEqual(review.status, 'pending');
  assert.strictEqual(review.email, 'jordan@example.com');
  assert.strictEqual(review.photos.length, 1);
  assert.strictEqual((await fetch(base + review.photos[0].url)).status, 200);
});

test('publishing shows it safely, without the email', async () => {
  const res = await adminApi('PUT', `/api/admin/reviews/${review.id}`, { ...review, status: 'published', photos: review.photos.map((p) => p.file) });
  assert.strictEqual(res.status, 200);
  const html = await (await fetch(`${base}/reviews`)).text();
  assert.match(html, /class="review-card/);
  assert.match(html, /Incredible work &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /jordan@example\.com/);
  assert.match(html, /<strong>5\.0<\/strong> out of 5 from 1 review/);
  assert.match(html, /2003 VW Golf GTI &middot; Headlight redesign/);
});

test('"show on home page" puts it on the home page', async () => {
  await adminApi('PUT', `/api/admin/reviews/${review.id}`, { ...review, status: 'published', featured: true, photos: review.photos.map((p) => p.file) });
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /What customers say/);
  assert.match(home, /Jordan S\./);
  await adminApi('PUT', `/api/admin/reviews/${review.id}`, { ...review, status: 'hidden', featured: true, photos: [] });
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /What customers say/, 'hidden reviews leave the home page');
  assert.doesNotMatch(await (await fetch(`${base}/reviews`)).text(), /Incredible work/);
});

test('you can add a review someone sent you, and delete reviews', async () => {
  let res = await adminApi('POST', '/api/admin/reviews', { name: '', text: '', rating: 9 });
  assert.strictEqual(res.status, 400);
  res = await adminApi('POST', '/api/admin/reviews', { name: 'Sam R.', text: 'Sent over Instagram: love them!', rating: 4, status: 'published', date: '2026-06-01' });
  assert.strictEqual(res.status, 201);
  const added = (await res.json()).review;
  assert.strictEqual(added.source, 'admin');
  assert.match(await (await fetch(`${base}/reviews`)).text(), /Sent over Instagram: love them!/);

  assert.strictEqual((await adminApi('DELETE', `/api/admin/reviews/${review.id}`)).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepStrictEqual(fs.readdirSync(path.join(dataDir, 'reviews', 'images')), [], 'its photos are deleted too');
});

test('spell check: browser checking on the form, and a typo list in the editor', async () => {
  const page = await (await fetch(`${base}/reviews`)).text();
  assert.match(page, /<textarea id="rv-text" name="text" spellcheck="true" autocapitalize="sentences" autocorrect="on"/);

  assert.strictEqual((await fetch(`${base}/api/admin/spellcheck`, { method: 'POST' })).status, 401);
  const res = await adminApi('POST', '/api/admin/spellcheck', { text: 'Teh halos and DRL bezels on my GTI look amazng. Gil’s retrofit was great, recieved fast. Zorbulated!' });
  assert.strictEqual(res.status, 200);
  const { mistakes } = await res.json();
  assert.deepStrictEqual(
    mistakes.map((m) => [m.word, m.suggestions[0]]),
    [
      ['Teh', 'The'],
      ['amazng', 'amazing'],
      ['recieved', 'received'],
      ['Zorbulated', mistakes[3].suggestions[0]],
    ]
  );

  // Real words used wrongly ("witch" for "which") are caught too.
  const g = await (await adminApi('POST', '/api/admin/spellcheck', { text: 'Easy to work with, witch is important. A wicked witch. Its a great build, brighter then stock. Your welcome. Break lights work. i love it.' })).json();
  assert.deepStrictEqual(
    g.mistakes.map((m) => [m.word, m.suggestions[0]]),
    [
      ['witch', 'which'],
      ['brighter then', 'brighter than'],
      ['Your welcome', "You're welcome"],
      ['Its a', "It's a"],
      ['Break lights', 'Brake lights'],
      ['i', 'I'],
    ]
  );
  assert.ok(g.mistakes.every((m) => m.note), 'each says why');

  // Added words stop being flagged, and are saved.
  assert.strictEqual((await adminApi('POST', '/api/admin/spellcheck/words', { word: 'Zorbulated' })).status, 200);
  assert.strictEqual((await adminApi('POST', '/api/admin/spellcheck/words', { word: '<b>' })).status, 400);
  const again = await (await adminApi('POST', '/api/admin/spellcheck', { text: 'Zorbulated!' })).json();
  assert.deepStrictEqual(again.mistakes, []);
  assert.match(fs.readFileSync(path.join(dataDir, 'dictionary.txt'), 'utf8'), /^Zorbulated$/m);
});
