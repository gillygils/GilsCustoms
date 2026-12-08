'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { hashPassword } = require('../lib/admin-auth');

const PASSWORD = 'pages test password';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-pages-'));

// Fake Cloudflare API
const purges = [];
const cf = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    purges.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });
});

let server;
let base;
let cookie;
before(async () => {
  cf.listen(0);
  await new Promise((r) => cf.once('listening', r));
  Object.assign(process.env, { DATA_DIR: dataDir, ADMIN_PASSWORD_HASH: hashPassword(PASSWORD), CLOUDFLARE_API_BASE: `http://127.0.0.1:${cf.address().port}` });
  delete process.env.SMTP_HOST;
  const app = require('../server');
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'CF-Connecting-IP': '192.0.2.90' },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
});
after(() => {
  server.close();
  cf.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const admin = (method, url, body) =>
  fetch(base + url, { method, headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const menuOf = (html) => [...html.match(/<ul class="nav-links" id="nav-links">([\s\S]*?)<\/ul>/)[1].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
const footerOf = (html) => [...html.match(/<h4>Pages<\/h4>\s*<ul>([\s\S]*?)<\/ul>/)[1].matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
const get = (p, headers = {}) => fetch(base + p, { headers, redirect: 'manual' });

test('the menu starts as before, and the editor lists every page', async () => {
  const home = await (await get('/')).text();
  assert.deepStrictEqual(menuOf(home), ['/', '/service', '/faq', '/shop', '/reviews', '/contact-us']);
  assert.deepStrictEqual(footerOf(home), ['/', '/service', '/faq', '/shop', '/reviews', '/contact-us', '/privacy']);
  assert.match(home, /<a href="\/" aria-current="page">Home<\/a>/);
  assert.strictEqual((await get('/api/admin/pages')).status, 401);
  const d = await (await admin('GET', '/api/admin/pages')).json();
  assert.deepStrictEqual(
    d.pages.map((p) => [p.key, p.menu, p.access]),
    [
      ['index', true, 'public'],
      ['service', true, 'public'],
      ['pricing', false, 'public'],
      ['faq', true, 'public'],
      ['shop', true, 'public'],
      ['reviews', true, 'public'],
      ['builds', false, 'public'],
      ['contact-us', false, 'public'],
      ['privacy', false, 'public'],
    ]
  );
});

test('turning on Builds and hiding FAQ changes every menu and clears Cloudflare', async () => {
  // Cloudflare details are saved without echoing the token back.
  let res = await admin('PUT', '/api/admin/pages', { pages: { builds: { menu: true, access: 'public' }, faq: { menu: true, access: 'hidden' } }, cloudflare: { zoneId: 'zone123', token: 'cf-secret-token' } });
  assert.strictEqual(res.status, 200);
  const d = await res.json();
  assert.match(d.message, /Cloudflare cache cleared/);
  assert.strictEqual(d.cloudflare.tokenSaved, '…oken');
  assert.doesNotMatch(JSON.stringify(d), /cf-secret-token/);
  assert.deepStrictEqual(purges.pop(), { url: '/zones/zone123/purge_cache', auth: 'Bearer cf-secret-token', body: { purge_everything: true } });

  for (const p of ['/', '/shop', '/service']) {
    const html = await (await get(p)).text();
    assert.ok(menuOf(html).includes('/builds'), `Builds in the menu on ${p}`);
    assert.ok(!menuOf(html).includes('/faq'), `FAQ gone from the menu on ${p}`);
    assert.ok(!footerOf(html).includes('/faq'), `FAQ gone from the footer on ${p}`);
  }
  assert.match(await (await get('/shop')).text(), /<a href="\/shop" aria-current="page">Shop<\/a>/);

  // Hidden: visitors get "not found", you still see it (never cached).
  assert.strictEqual((await get('/faq')).status, 404);
  const mine = await get('/faq', { Cookie: cookie });
  assert.strictEqual(mine.status, 200);
  assert.strictEqual(mine.headers.get('cache-control'), 'no-store, private');
  assert.doesNotMatch(await (await get('/sitemap.xml')).text(), /\/faq</);

  await admin('PUT', '/api/admin/pages', { pages: { faq: { menu: true, access: 'public' }, builds: { menu: false, access: 'public' } } });
  assert.strictEqual((await get('/faq')).status, 200);
});

test('a password page asks for the password, then remembers it', async () => {
  // Locking needs a password.
  assert.strictEqual((await admin('PUT', '/api/admin/pages', { pages: { shop: { menu: true, access: 'locked' } } })).status, 400);
  assert.strictEqual((await admin('PUT', '/api/admin/pages', { pages: { shop: { menu: true, access: 'locked', password: 'tail-lights' } } })).status, 200);

  for (const p of ['/shop', '/shop/anything?x=1']) {
    const res = await get(p);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('cache-control'), 'no-store, private');
    const html = await res.text();
    assert.match(html, /Password protected/);
    assert.match(html, /noindex/);
  }
  assert.doesNotMatch(await (await get('/sitemap.xml')).text(), /\/shop</);
  assert.ok(menuOf(await (await get('/')).text()).includes('/shop'), 'still in the menu');

  const unlock = (password, next = '/shop') =>
    fetch(`${base}/unlock`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '198.51.100.9' }, body: new URLSearchParams({ page: 'shop', password, next }) });
  const wrong = await unlock('nope');
  assert.strictEqual(wrong.status, 401);
  assert.match(await wrong.text(), /isn&#39;t right|isn't right/);

  // Only same-site redirects after unlocking.
  assert.strictEqual((await unlock('tail-lights', 'https://evil.example/')).headers.get('location'), '/shop');
  const ok = await unlock('tail-lights', '/shop?ref=bookmark');
  assert.strictEqual(ok.status, 303);
  assert.strictEqual(ok.headers.get('location'), '/shop?ref=bookmark');
  const pass = ok.headers.get('set-cookie').split(';')[0];
  const page = await get('/shop', { Cookie: pass });
  assert.strictEqual(page.status, 200);
  assert.strictEqual(page.headers.get('cache-control'), 'no-store, private');
  assert.match(await page.text(), /Parts, kits &amp; lights/);

  // A forged pass doesn't work, and a new password ends old passes.
  assert.match(await (await get('/shop', { Cookie: pass.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')) })).text(), /Password protected/);
  await admin('PUT', '/api/admin/pages', { pages: { shop: { menu: true, access: 'locked', password: 'new-password' } } });
  assert.match(await (await get('/shop', { Cookie: pass })).text(), /Password protected/);

  // The home page can't be hidden or locked.
  await admin('PUT', '/api/admin/pages', { pages: { index: { menu: true, access: 'hidden' }, shop: { menu: true, access: 'public' } } });
  assert.strictEqual((await get('/')).status, 200);
  assert.strictEqual((await get('/shop')).status, 200);
});
