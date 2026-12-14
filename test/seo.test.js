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

test('link previews, business details and breadcrumbs', async () => {
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /"@type":"Organization","name":"Gils Customs"/);
  assert.match(home, /"logo":"https:\/\/gilscustoms\.com\/img\/logo\.png"/);
  assert.match(home, /"sameAs":\["https:\/\/www\.instagram\.com\/gilscustoms\/","https:\/\/www\.youtube\.com\/@GilsCustoms"\]/);
  assert.strictEqual((home.match(/property="og:title"/g) || []).length, 1, 'one set of preview tags');
  assert.strictEqual((await fetch(`${base}/img/logo.png`)).status, 200);

  const faq = await (await fetch(`${base}/faq`)).text();
  assert.match(faq, /<meta property="og:title" content="FAQ \| Gils Customs/);
  assert.match(faq, /<meta property="og:url" content="https:\/\/gilscustoms\.com\/faq">/);
  assert.match(faq, /<meta name="twitter:card" content="summary_large_image">/);
  assert.doesNotMatch(faq, /"@type":"Organization"/);

  const item = await (await fetch(`${base}/shop/halo-kit`)).text();
  assert.match(item, /<meta property="og:type" content="product">/);
  assert.match(item, /"@type":"BreadcrumbList".*"name":"Shop","item":"https:\/\/gilscustoms\.com\/shop"/);
  assert.match(item, /"position":3,"name":"Halo Kit","item":"https:\/\/gilscustoms\.com\/shop\/halo-kit"/);
});

test('builds gallery: drafts stay private, published builds get a page and a sitemap entry', async () => {
  // Empty gallery: page exists but isn't indexed or linked in the menu.
  let page = await (await fetch(`${base}/builds`)).text();
  assert.match(page, /Builds coming soon/);
  assert.match(page, /noindex/);
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /href="\/builds"/, 'not in the menu yet');

  assert.strictEqual((await fetch(`${base}/api/admin/builds`)).status, 401);
  const bad = await admin('POST', '/api/admin/builds', { title: 'X', video: 'https://vimeo.com/123' });
  assert.strictEqual(bad.status, 400);
  const made = await admin('POST', '/api/admin/builds', {
    title: '2003 GTI Headlight Redesign',
    vehicle: '2003 VW Golf GTI',
    service: 'Headlight redesign',
    date: '2026-11-20',
    summary: 'Bi-LED projectors with custom <b>halos</b>.',
    story: 'First paragraph.\n\nSecond paragraph.',
    video: 'https://youtu.be/dQw4w9WgXcQ',
  });
  assert.strictEqual(made.status, 201);
  const build = (await made.json()).build;
  assert.strictEqual(build.status, 'draft');
  assert.strictEqual(build.slug, '2003-gti-headlight-redesign');

  // Draft: hidden from visitors, previewable by you.
  assert.strictEqual((await fetch(`${base}/builds/${build.slug}`)).status, 404);
  const preview = await fetch(`${base}/builds/${build.slug}`, { headers: { Cookie: cookie } });
  assert.strictEqual(preview.status, 200);
  assert.match(await preview.text(), /Draft preview/);
  assert.doesNotMatch(await (await fetch(`${base}/sitemap.xml`)).text(), /builds/);

  await admin('PUT', `/api/admin/builds/${build.id}`, { ...build, status: 'published', images: [] });
  page = await (await fetch(`${base}/builds`)).text();
  assert.doesNotMatch(page, /noindex/);
  assert.match(page, /2003 GTI Headlight Redesign/);
  assert.match(page, /2003 VW Golf GTI &middot; Headlight redesign/);
  const one = await (await fetch(`${base}/builds/${build.slug}`)).text();
  assert.match(one, /<p>First paragraph\.<\/p>\s*<p>Second paragraph\.<\/p>/);
  assert.match(one, /Bi-LED projectors with custom &lt;b&gt;halos&lt;\/b&gt;\./);
  assert.match(one, /youtube\.com\/watch\?v=dQw4w9WgXcQ/);
  assert.match(one, /"@type":"Article"/);
  assert.match(one, /<link rel="canonical" href="https:\/\/gilscustoms\.com\/builds\/2003-gti-headlight-redesign">/);
  const xml = await (await fetch(`${base}/sitemap.xml`)).text();
  assert.match(xml, /<loc>https:\/\/gilscustoms\.com\/builds<\/loc>/);
  assert.match(xml, /<loc>https:\/\/gilscustoms\.com\/builds\/2003-gti-headlight-redesign<\/loc>/);

  // Renaming a published build keeps its address (links and Google keep working).
  const renamed = await (await admin('PUT', `/api/admin/builds/${build.id}`, { ...build, title: 'GTI Projector Build', status: 'published', images: [] })).json();
  assert.strictEqual(renamed.build.slug, build.slug);
  assert.strictEqual((await admin('DELETE', `/api/admin/builds/${build.id}`)).status, 200);
  assert.strictEqual((await fetch(`${base}/builds/${build.slug}`)).status, 404);
});

test('build photos can credit whoever took them', async () => {
  const sharp = require('sharp');
  const made = (await (await admin('POST', '/api/admin/builds', { title: 'Credit Test Build', status: 'published' })).json()).build;
  const fd = new FormData();
  for (const color of ['#2ccbff', '#ff9400']) {
    const buf = await sharp({ create: { width: 800, height: 600, channels: 3, background: color } }).jpeg().toBuffer();
    fd.append('images', new Blob([buf], { type: 'image/jpeg' }), 'p.jpg');
  }
  const up = await fetch(`${base}/api/admin/builds/${made.id}/images`, { method: 'POST', headers: { Cookie: cookie, Origin: base, 'X-GC-Admin': '1' }, body: fd });
  const b = (await up.json()).build;
  const [one, two] = b.images.map((i) => i.file);
  const saved = await (
    await admin('PUT', `/api/admin/builds/${b.id}`, { ...b, status: 'published', images: [one, two], credits: { [one]: '@jordan_gti', [two]: 'Sam <b>R.</b>' } })
  ).json();
  assert.deepStrictEqual(
    saved.build.images.map((i) => i.credit),
    ['@jordan_gti', 'Sam <b>R.</b>']
  );
  const html = await (await fetch(`${base}/builds/${b.slug}`)).text();
  assert.match(html, /<p class="photo-credit" id="gallery-credit">Photo: <a href="https:\/\/www\.instagram\.com\/jordan_gti\/"[^>]*>@jordan_gti<\/a><\/p>/);
  assert.match(html, /data-credit="Photo: Sam &amp;lt;b&amp;gt;R\.&amp;lt;\/b&amp;gt;"/, 'escaped, never raw HTML');
  assert.doesNotMatch(html, /<b>R\.<\/b>/);
  // Saving without credits keeps them.
  const kept = await (await admin('PUT', `/api/admin/builds/${b.id}`, { ...b, status: 'published', images: [one, two] })).json();
  assert.strictEqual(kept.build.images[0].credit, '@jordan_gti');
  await admin('DELETE', `/api/admin/builds/${b.id}`);
});
