'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword } = require('../lib/admin-auth');

const PASSWORD = 'seo test password';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gilscustoms-seo-'));
Object.assign(process.env, { DATA_DIR: dataDir, ADMIN_PASSWORD_HASH: hashPassword(PASSWORD) });
delete process.env.SITE_URL;
delete process.env.SMTP_HOST;

const app = require('../server');
let server;
let base;
let cookie;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'CF-Connecting-IP': '192.0.2.77' },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
});
after(() => {
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const admin = (method, url, body) =>
  fetch(base + url, { method, headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('robots.txt points to the sitemap and keeps private pages out', async () => {
  const res = await fetch(`${base}/robots.txt`);
  assert.strictEqual(res.status, 200);
  const txt = await res.text();
  assert.match(txt, /^Sitemap: https:\/\/gilscustoms\.com\/sitemap\.xml$/m);
  for (const p of ['/admin', '/api/', '/cart', '/account']) assert.match(txt, new RegExp(`^Disallow: ${p.replace('/', '\\/')}$`, 'm'));
});

test('the sitemap lists public pages and visible shop items only', async () => {
  await admin('POST', '/api/admin/products', { name: 'Halo Kit', price: '100', status: 'active', description: 'x' });
  await admin('POST', '/api/admin/products', { name: 'Secret Prototype', price: '100', status: 'hidden', description: 'x' });
  const res = await fetch(`${base}/sitemap.xml`);
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /xml/);
  const xml = await res.text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].replace('https://gilscustoms.com', ''));
  for (const p of ['/', '/service', '/pricing', '/faq', '/contact-us', '/privacy', '/shop', '/reviews', '/shop/halo-kit']) assert.ok(locs.includes(p), `${p} in sitemap`);
  for (const p of ['/thanks', '/404', '/cart', '/account', '/admin', '/shop/secret-prototype']) assert.ok(!locs.includes(p), `${p} not in sitemap`);
  assert.match(xml, /<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
});

test('pages say their one official address', async () => {
  const canon = async (p) => ((await (await fetch(base + p)).text()).match(/<link rel="canonical" href="([^"]+)">/g) || []);
  assert.deepStrictEqual(await canon('/'), ['<link rel="canonical" href="https://gilscustoms.com/">']);
  assert.deepStrictEqual(await canon('/faq?utm_source=x'), ['<link rel="canonical" href="https://gilscustoms.com/faq">']);
  assert.deepStrictEqual(await canon('/shop'), ['<link rel="canonical" href="https://gilscustoms.com/shop">']);
  assert.deepStrictEqual(await canon('/shop/halo-kit'), ['<link rel="canonical" href="https://gilscustoms.com/shop/halo-kit">']);
  assert.deepStrictEqual(await canon('/reviews'), ['<link rel="canonical" href="https://gilscustoms.com/reviews">']);
  assert.deepStrictEqual(await canon('/thanks'), []);
  assert.deepStrictEqual(await canon('/cart'), []);
  // The shop pages reuse the contact page's layout but not its canonical link.
  assert.deepStrictEqual(await canon('/contact-us'), ['<link rel="canonical" href="https://gilscustoms.com/contact-us">']);
});
