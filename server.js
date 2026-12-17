'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const nodemailer = require('nodemailer');
const { createAuth, loadSecret } = require('./lib/admin-auth');
const { createAccounts } = require('./lib/accounts');
const { mountQuotes } = require('./lib/quotes');
const { mountBuilds } = require('./lib/builds');
const { createPages, PAGES } = require('./lib/pages');
const { mountSpell } = require('./lib/spell');
const { mountShop } = require('./lib/shop');
const { mountReviews } = require('./lib/reviews');
const { mountCheckout } = require('./lib/checkout');
const { createSettings, US_STATES } = require('./lib/settings');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAIL_TO = process.env.MAIL_TO || 'david@gilscustoms.com';
const MAIL_FROM = process.env.MAIL_FROM || process.env.SMTP_USER || MAIL_TO;
const SEND_AUTO_REPLY = process.env.AUTO_REPLY === 'true';
// Cloudflare Turnstile spam check. The site key is public; the secret key
// must only ever live in .env. Without the secret the forms work without it.
const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || '0x4AAAAAAFtIJ4PiRVSJ107w';
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || '';
const TURNSTILE_ENABLED = Boolean(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY);
const TURNSTILE_VERIFY_URL =
  process.env.TURNSTILE_VERIFY_URL || 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// Only passes earned on these hostnames, by the contact form, are accepted.
const TURNSTILE_HOSTNAMES = (process.env.TURNSTILE_HOSTNAMES || 'gilscustoms.com,www.gilscustoms.com')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const TURNSTILE_ACTION = 'contact';

const MAX_PHOTOS = 4;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
// Bots tend to submit instantly; people take at least a few seconds.
const MIN_FILL_TIME_MS = 3000;

// What visitors can pick in "What are you looking for?". Keys match the form
// options and public/js/pricing.js; fee is the starting build fee shown.
const SERVICES = {
  'hl-retrofit': { name: 'Headlight retrofit', fee: 1250 },
  'hl-plus': { name: 'Headlight retrofit + halos or sequential', fee: 1350 },
  'hl-redesign': { name: 'Headlight redesign', fee: 3000 },
  'tl-retrofit': { name: 'Tail light retrofit (OEM+)', fee: 750 },
  'tl-redesign': { name: 'Tail light redesign', fee: 1250 },
  'fog-retrofit': { name: 'Fog light retrofit', fee: 500 },
  'fog-custom': { name: 'Fog light redesign', fee: 1000 },
  'full-redesign': { name: 'Full redesign: headlights + tail lights', fee: 4000 },
  offroad: { name: 'Off-road: ATV, UTV or dirt bike', fee: 550, flat: true },
  moto: { name: 'Motorcycle', fee: 550, flat: true },
  other: { name: 'Something else (custom quote)', fee: 0 },
  unsure: { name: 'Not sure yet', fee: 0 },
};

const FIELD_LIMITS = {
  name: 100,
  email: 200,
  phone: 40,
  // Longer than a year so the 4-digit check sees extra digits instead of a trimmed value.
  year: 10,
  vehicle: 150,
  service: 100,
  heard: 100,
  message: 5000,
  source: 40,
};

fs.mkdirSync(path.join(DATA_DIR, 'uploads'), { recursive: true });

// ---------------------------------------------------------------------------
// Mail
// ---------------------------------------------------------------------------

const smtpConfigured = Boolean(process.env.SMTP_HOST);
const transporter = smtpConfigured
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
    })
  : null;

if (!smtpConfigured) {
  console.warn(
    '[contact] SMTP_HOST is not set: form submissions will be saved to ' +
      path.join(DATA_DIR, 'submissions.jsonl') +
      ' but NOT emailed. See README.md to set up email.'
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Behind the Cloudflare Tunnel every request arrives from localhost, so use
// the visitor address Cloudflare passes along when it's there.
function clientIp(req) {
  return req.get('cf-connecting-ip') || req.ip;
}

// Returns '' when the submission passes, otherwise a short reason for the log.
// Fails closed: if Cloudflare can't be reached, the submission is rejected.
async function turnstileProblem(token, ip) {
  if (!TURNSTILE_ENABLED) return '';
  if (typeof token !== 'string' || !token) return 'no token';
  if (token.length > 2048) return 'token too long';
  if (!TURNSTILE_HOSTNAMES.length) return 'no allowed hostnames configured';
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      body: new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return `siteverify returned HTTP ${res.status}`;
    const data = await res.json();
    if (data.success !== true) return `not valid (${(data['error-codes'] || []).join(', ') || 'no reason given'})`;
    if (data.action !== TURNSTILE_ACTION) return `wrong action "${data.action}"`;
    if (!TURNSTILE_HOSTNAMES.includes(String(data.hostname).toLowerCase())) return `wrong hostname "${data.hostname}"`;
    return '';
  } catch (e) {
    return `siteverify unreachable (${e.message})`;
  }
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE_LIMIT_MAX;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, times] of hits) {
    if (times.every((t) => now - t >= RATE_LIMIT_WINDOW_MS)) hits.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS).unref();

function wantsJson(req) {
  return (req.get('accept') || '').includes('application/json');
}

function reply(req, res, status, message) {
  if (wantsJson(req)) return res.status(status).json({ ok: status < 400, message });
  if (status < 400) return res.redirect(303, '/thanks');
  return res
    .status(status)
    .type('html')
    .send(
      `<!doctype html><meta charset="utf-8"><title>Message not sent</title>` +
        `<p style="font-family:sans-serif">${escapeHtml(message)}</p>` +
        `<p style="font-family:sans-serif"><a href="javascript:history.back()">Go back</a></p>`
    );
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
// Behind Caddy / a tunnel, so trust the first proxy for the client IP.
app.set('trust proxy', 1);
// Marks every answer as coming from this server, so the Cloudflare offline
// Worker (deploy/offline) can tell a real error page from "server unreachable".
app.use((req, res, next) => {
  res.set('X-GC-Origin', '1');
  next();
});

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: MAX_PHOTOS, fileSize: MAX_PHOTO_BYTES, fields: 20 },
  fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
});

app.post('/api/contact', (req, res) => {
  upload.array('photos', MAX_PHOTOS)(req, res, async (err) => {
    if (err) {
      const msg =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'One of your photos is over 8 MB. Please send smaller photos.'
          : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE'
            ? `Please attach no more than ${MAX_PHOTOS} photos.`
            : 'Something went wrong reading your message. Please try again.';
      return reply(req, res, 400, msg);
    }

    const body = req.body || {};

    // Honeypot: real visitors never see or fill this field.
    if (body.website) return reply(req, res, 200, 'Thanks!');
    const startedAt = Number(body.started_at);
    if (startedAt && Date.now() - startedAt < MIN_FILL_TIME_MS) {
      return reply(req, res, 200, 'Thanks!');
    }

    const ip = clientIp(req);
    if (rateLimited(ip)) {
      return reply(req, res, 429, 'Too many messages in a short time. Please try again in a few minutes.');
    }

    const f = {};
    for (const [key, max] of Object.entries(FIELD_LIMITS)) f[key] = clean(body[key], max);

    if (!f.name) return reply(req, res, 400, 'Please enter your name.');
    if (!EMAIL_RE.test(f.email)) return reply(req, res, 400, 'Please enter a valid email address.');
    const year = Number(f.year);
    if (!/^\d{4}$/.test(f.year) || year < 1900 || year > new Date().getFullYear() + 2) {
      return reply(req, res, 400, "Please enter your vehicle's year (4 digits, like 2015).");
    }
    if (!f.message) return reply(req, res, 400, 'Please tell us a little about your project.');
    const service = SERVICES[f.service];
    if (!service) return reply(req, res, 400, "Please choose what you're looking for.");
    if (body.ack !== 'yes') {
      return reply(req, res, 400, "Please confirm you've read the pricing before sending.");
    }

    const problem = await turnstileProblem(body['cf-turnstile-response'], ip);
    if (problem) {
      console.log(`[contact] rejected a submission that failed the spam check: ${problem} (${ip})`);
      return reply(
        req,
        res,
        403,
        `The spam check didn't pass. Please refresh the page and try again, or email ${MAIL_TO}.`
      );
    }

    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const photos = (req.files || []).map((file, i) => ({
      filename: `${i + 1}-${path.basename(file.originalname).replace(/[^\w.-]/g, '_').slice(-80)}`,
      content: file.buffer,
      contentType: file.mimetype,
    }));

    // Always keep a copy on disk so nothing is lost if email fails.
    try {
      if (photos.length) {
        const dir = path.join(DATA_DIR, 'uploads', id);
        fs.mkdirSync(dir, { recursive: true });
        for (const p of photos) fs.writeFileSync(path.join(dir, p.filename), p.content);
      }
      const record = { id, receivedAt: new Date().toISOString(), ip, ...f, photos: photos.map((p) => p.filename) };
      fs.appendFileSync(path.join(DATA_DIR, 'submissions.jsonl'), JSON.stringify(record) + '\n');
    } catch (e) {
      console.error('[contact] could not save submission', e);
    }

    // Start a quote for it in the editor's Quotes tab.
    let started = null;
    try {
      started = quoteDesk.startFromRequest({ ...f, service, submissionId: id, photos: photos.map((p) => p.filename) });
    } catch (e) {
      console.error('[contact] could not start a quote', e);
    }

    if (!transporter) {
      console.log(`[contact] saved submission ${id} from ${f.email} (email not configured)`);
      return reply(req, res, 200, "Thanks! We'll get back to you soon.");
    }

    const vehicle = [f.year, f.vehicle].filter(Boolean).join(' ');
    const lookingFor = service.fee
      ? `${service.name} (build fee ${service.flat ? '' : 'from '}$${service.fee.toLocaleString('en-US')})`
      : service.name;
    const rows = [
      ['Name', f.name],
      ['Email', f.email],
      ['Phone', f.phone],
      ['Vehicle', vehicle],
      ['Looking for', lookingFor],
      ['Pricing confirmed', 'Yes, saw the pricing page and checked the box'],
      ['Heard about us', f.heard],
      ['Sent from', f.source],
    ].filter(([, v]) => v);

    const text =
      rows.map(([k, v]) => `${k}: ${v}`).join('\n') +
      `\n\nMessage:\n${f.message}\n\n` +
      (photos.length ? `${photos.length} photo(s) attached.\n` : '') +
      (started ? `Quote started: ${started.number}. Open it in the editor: ${req.protocol}://${req.get('host')}/admin#quotes\n` : '') +
      `Submission ID: ${id}`;

    const html =
      `<table cellpadding="6" style="border-collapse:collapse;font-family:sans-serif">` +
      rows.map(([k, v]) => `<tr><td><b>${escapeHtml(k)}</b></td><td>${escapeHtml(v)}</td></tr>`).join('') +
      `</table><p style="font-family:sans-serif;white-space:pre-wrap">${escapeHtml(f.message)}</p>` +
      (started
        ? `<p style="font-family:sans-serif">Quote <b>${escapeHtml(started.number)}</b> was started for this request. <a href="${escapeHtml(`${req.protocol}://${req.get('host')}/admin#quotes`)}">Open it in the editor</a>.</p>`
        : '') +
      `<p style="font-family:sans-serif;color:#888;font-size:12px">Submission ID: ${id}</p>`;

    try {
      await transporter.sendMail({
        from: { name: 'Gils Customs Website', address: MAIL_FROM },
        to: MAIL_TO,
        replyTo: { name: f.name, address: f.email },
        subject: `New build inquiry: ${service.name}, ${vehicle} (${f.name})`,
        text,
        html,
        attachments: photos,
      });

      if (SEND_AUTO_REPLY) {
        await transporter
          .sendMail({
            from: { name: 'Gils Customs', address: MAIL_FROM },
            to: f.email,
            replyTo: MAIL_TO,
            subject: 'Thanks for reaching out to Gils Customs',
            text:
              `Hi ${f.name},\n\nThanks for reaching out! I got your message and will get back to you ` +
              `as soon as I can, usually within a day or two.\n\nIn the meantime, you can check out recent ` +
              `builds on Instagram (@gilscustoms) and YouTube (@GilsCustoms).\n\n- David, Gils Customs`,
          })
          .catch((e) => console.error('[contact] auto-reply failed', e.message));
      }
    } catch (e) {
      console.error(`[contact] email failed for ${id}; submission is saved on disk`, e.message);
      return reply(
        req,
        res,
        502,
        `Your message couldn't be emailed right now. Please email ${MAIL_TO} directly or DM @gilscustoms on Instagram.`
      );
    }

    console.log(`[contact] emailed submission ${id} from ${f.email}`);
    return reply(req, res, 200, "Thanks! We'll get back to you soon.");
  });
});

app.get('/healthz', (req, res) => res.type('text').send('ok'));

// Old Wix URLs.
app.get(['/home', '/services'], (req, res) => res.redirect(301, req.path === '/home' ? '/' : '/service'));
app.get('/contact', (req, res) => res.redirect(301, '/contact-us'));
app.get('/category/shop', (req, res) => res.redirect(301, '/shop'));

// ---------------------------------------------------------------------------
// Pages and caching
// ---------------------------------------------------------------------------

// Pages are read once at startup and their CSS/JS links get a content hash
// (?v=...), so those files can be cached for a year while a deploy (which
// restarts the service) still shows changes right away.
const VERSIONED_ASSETS = ['css/style.css', 'css/pricing.css', 'css/shop.css', 'js/main.js', 'js/pricing.js', 'js/shop.js'];
const assetHash = crypto.createHash('sha256');
for (const asset of VERSIONED_ASSETS) assetHash.update(fs.readFileSync(path.join(PUBLIC_DIR, asset)));
const ASSET_VERSION = assetHash.digest('hex').slice(0, 10);

function applyTurnstile(html) {
  return TURNSTILE_ENABLED
    ? html.split('__TURNSTILE_SITE_KEY__').join(TURNSTILE_SITE_KEY)
    : html.replace(/\s*<div class="cf-turnstile"[^>]*><\/div>/g, '');
}

// The site's public address, for canonical links and the sitemap.
const SITE_URL = (process.env.SITE_URL || 'https://gilscustoms.com').replace(/\/+$/, '');
const canonical = (urlPath) => `<link rel="canonical" href="${SITE_URL}${urlPath}">`;
const DEFAULT_IMAGE = '/img/banner.jpg';
const ldScript = (data) => `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;

// Everything search engines and link previews read from a page's <head>:
// canonical link, Open Graph / Twitter card tags, and breadcrumbs.
// title and description arrive already HTML-escaped.
function seoHead({ path: urlPath, title, description, image, type = 'website', breadcrumbs }) {
  const url = SITE_URL + urlPath;
  const img = /^https?:/.test(image || '') ? image : SITE_URL + (image || DEFAULT_IMAGE);
  const tags = [
    canonical(urlPath),
    `<meta property="og:site_name" content="Gils Customs">`,
    `<meta property="og:type" content="${type}">`,
    `<meta property="og:url" content="${escapeHtml(url)}">`,
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:image" content="${escapeHtml(img)}">`,
    `<meta name="twitter:card" content="summary_large_image">`,
  ];
  if (breadcrumbs && breadcrumbs.length) {
    tags.push(
      ldScript({
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: breadcrumbs.map(([name, p], i) => ({ '@type': 'ListItem', position: i + 1, name, item: SITE_URL + p })),
      })
    );
  }
  return tags.map((t) => `  ${t}\n`).join('');
}

// Who you are, for Google: shown on the home page.
const ORGANIZATION = ldScript([
  {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'Gils Customs',
    url: `${SITE_URL}/`,
    logo: `${SITE_URL}/img/logo.png`,
    image: `${SITE_URL}${DEFAULT_IMAGE}`,
    email: MAIL_TO,
    description: 'Custom headlight and taillight builds, projector retrofits, RGB and sequential lighting, and custom LED PCB design. Built to order and shipped nationwide.',
    sameAs: ['https://www.instagram.com/gilscustoms/', 'https://www.youtube.com/@GilsCustoms'],
  },
  { '@context': 'https://schema.org', '@type': 'WebSite', name: 'Gils Customs', url: `${SITE_URL}/` },
]);
// Static pages that belong in search results (thanks and 404 don't).
const INDEXED_PAGES = ['index', 'service', 'pricing', 'faq', 'contact-us', 'privacy'];

const pages = new Map();
for (const file of fs.readdirSync(PUBLIC_DIR)) {
  if (!file.endsWith('.html')) continue;
  let html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8');
  for (const asset of VERSIONED_ASSETS) html = html.split(`/${asset}"`).join(`/${asset}?v=${ASSET_VERSION}"`);
  pages.set(file.slice(0, -'.html'.length), applyTurnstile(html));
}
// Each page's own title and description, reused for link previews.
const pageMeta = new Map(
  [...pages].map(([name, html]) => [
    name,
    {
      title: (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || 'Gils Customs',
      description: (html.match(/<meta name="description" content="([^"]*)">/) || [])[1] || '',
    },
  ])
);

// Pages built by the server (the shop) reuse the contact page's header and
// footer. Values go in through replacer functions so a "$" in a product name
// can't be read as a replacement pattern.
const [shellHead, shellRest] = pages.get('contact-us').split('<main id="main">');
const shellFoot = shellRest.split('</main>')[1];
function shell({ title, description, body, current, noindex, path: urlPath, image, type, breadcrumbs }) {
  let head = shellHead
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${title}</title>`)
    .replace(
      /<meta name="description" content="[^"]*">/,
      () => `<meta name="description" content="${description}">${noindex ? '\n  <meta name="robots" content="noindex, nofollow">' : ''}`
    )
    .replace(' aria-current="page"', '')
    .replace(/\n\s*<link rel="stylesheet" href="\/css\/pricing\.css[^"]*">/, '')
    .replace(
      '</head>',
      () => `  <link rel="stylesheet" href="/css/shop.css?v=${ASSET_VERSION}">\n${urlPath && !noindex ? seoHead({ path: urlPath, title, description, image, type, breadcrumbs }) : ''}</head>`
    );
  if (current) head = head.replace(`<a href="${current}">`, () => `<a href="${current}" aria-current="page">`);
  const foot = shellFoot
    .replace(/\n\s*<script src="\/js\/pricing\.js[^"]*" defer><\/script>/, '')
    .replace('</body>', () => `  <script src="/js/shop.js?v=${ASSET_VERSION}" defer></script>\n</body>`);
  const currentKey = (PAGES.find((p) => p.path === current) || {}).key;
  return applyTurnstile(sitePages.applyNav(`${head}<main id="main">${body}\n  </main>${foot}`, currentKey));
}

const auth = createAuth({ dataDir: DATA_DIR, passwordHash: process.env.ADMIN_PASSWORD_HASH, clientIp });
if (!auth.enabled) console.warn('[admin] ADMIN_PASSWORD_HASH is not set: the shop editor stays locked. Run npm run set-admin-password.');
const settings = createSettings(DATA_DIR);
// Pages tab: menu on/off, hidden or password-locked pages. The guard runs
// before every page route below.
const sitePages = createPages({ dataDir: DATA_DIR, auth, shell, escapeHtml, clientIp, secret: loadSecret(DATA_DIR) });
app.use(sitePages.guard((res) => sendPage(res, '404', 404)));
sitePages.mount(app);
mountSpell(app, { dataDir: DATA_DIR, auth });
const shop = mountShop(app, {
  dataDir: DATA_DIR,
  auth,
  shell,
  escapeHtml,
  clean,
  clientIp,
  rateLimited,
  turnstileProblem,
  EMAIL_RE,
  MIN_FILL_TIME_MS,
  mail: { transporter, MAIL_TO, MAIL_FROM, SEND_AUTO_REPLY },
});
const accounts = createAccounts({ dataDir: DATA_DIR, secret: loadSecret(DATA_DIR), clean, EMAIL_RE, US_STATES });
const checkout = mountCheckout(app, {
  dataDir: DATA_DIR,
  auth,
  settings,
  shop,
  accounts,
  shell,
  clean,
  clientIp,
  escapeHtml,
  EMAIL_RE,
  mail: { transporter, MAIL_TO, MAIL_FROM },
});
shop.setCheckout(checkout.checkoutSection);
const builds = mountBuilds(app, { dataDir: DATA_DIR, auth, shell, escapeHtml, clean });
const quoteDesk = mountQuotes(app, { dataDir: DATA_DIR, auth, clean, EMAIL_RE, mail: { transporter, MAIL_TO, MAIL_FROM } });
const reviews = mountReviews(app, {
  getProduct: (id) => shop.store.get(id) || null,
  // A review gets "Verified purchase" if that email has a paid order for the item.
  verifiedBuyer: (email, productId) =>
    checkout.orders
      .all()
      .some((o) => o.buyer.email.toLowerCase() === String(email).toLowerCase() && o.status !== 'refunded' && o.items.some((i) => i.id === productId)),
  dataDir: DATA_DIR,
  auth,
  shell,
  escapeHtml,
  clean,
  clientIp,
  rateLimited,
  turnstileProblem,
  EMAIL_RE,
  MIN_FILL_TIME_MS,
  services: SERVICES,
  mail: { transporter, MAIL_TO, MAIL_FROM },
});
shop.setReviews(reviews);

// Browsers re-check pages on every visit (a cheap 304 when nothing changed);
// Cloudflare's edge may keep them for an hour when a Cache Rule allows it.
const PAGE_CACHE = 'public, max-age=0, s-maxage=3600, must-revalidate';
// The home page shows featured reviews, so Cloudflare only keeps it 5 minutes.
const HOME_CACHE = 'public, max-age=0, s-maxage=300, must-revalidate';
const YEAR = 'public, max-age=31536000, immutable';

function sendPage(res, name, status = 200) {
  let html = sitePages.applyNav(pages.get(name), name);
  if (name === 'index') html = html.replace('<!-- FEATURED_REVIEWS -->', () => reviews.homeSection());
  if (status === 200 && INDEXED_PAGES.includes(name)) {
    const { title, description } = pageMeta.get(name);
    const head = seoHead({ path: name === 'index' ? '/' : `/${name}`, title, description }) + (name === 'index' ? `  ${ORGANIZATION}\n` : '');
    html = html.replace('</head>', () => `${head}</head>`);
  }
  res
    .status(status)
    .set('Cache-Control', status !== 200 ? 'no-store' : name === 'index' ? HOME_CACHE : PAGE_CACHE)
    .type('html')
    .send(html);
}

// The contact forms post here only when JavaScript is off. Their details
// can't be carried over without it, so open the form on /pricing instead.
app.post('/pricing', (req, res) => res.redirect(303, '/pricing#send'));
app.get(/^\/(.+)\.html$/, (req, res) => res.redirect(301, req.params[0] === 'index' ? '/' : `/${req.params[0]}`));
app.get('/', (req, res) => sendPage(res, 'index'));

// ---- For search engines -------------------------------------------------------

app.get('/robots.txt', (req, res) => {
  res
    .set('Cache-Control', PAGE_CACHE)
    .type('text/plain')
    .send(['User-agent: *', 'Disallow: /admin', 'Disallow: /api/', 'Disallow: /cart', 'Disallow: /account', 'Disallow: /thanks', '', `Sitemap: ${SITE_URL}/sitemap.xml`, ''].join('\n'));
});

// Every public page, plus each shop item, with when it last changed. New
// products appear here automatically.
app.get('/sitemap.xml', (req, res) => {
  const day = (d) => new Date(d).toISOString().slice(0, 10);
  const fileDate = (name) => day(fs.statSync(path.join(PUBLIC_DIR, `${name}.html`)).mtime);
  const visible = shop.store.all().filter((p) => p.status !== 'hidden');
  const newest = (dates) => dates.filter(Boolean).sort().pop();
  const urls = [
    ...INDEXED_PAGES.filter(sitePages.isPublic).map((name) => ({ loc: name === 'index' ? '/' : `/${name}`, lastmod: fileDate(name) })),
  ];
  // Hidden or password pages stay out.
  if (sitePages.isPublic('shop')) {
    urls.push({ loc: '/shop', lastmod: newest(visible.map((p) => day(p.updatedAt || p.createdAt))) || fileDate('index') });
    urls.push(...visible.map((p) => ({ loc: `/shop/${encodeURIComponent(p.slug)}`, lastmod: day(p.updatedAt || p.createdAt) })));
  }
  if (sitePages.isPublic('reviews')) {
    urls.push({ loc: '/reviews', lastmod: newest(reviews.store.all().filter((r) => r.status === 'published' && !r.product).map((r) => r.date)) || fileDate('index') });
  }
  // The build gallery, once something is published there.
  const done = builds.published();
  if (done.length && sitePages.isPublic('builds')) {
    urls.push({ loc: '/builds', lastmod: newest(done.map((b) => day(b.updatedAt))) });
    urls.push(...done.map((b) => ({ loc: `/builds/${encodeURIComponent(b.slug)}`, lastmod: day(b.updatedAt) })));
  }
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => `  <url><loc>${escapeHtml(SITE_URL + u.loc)}</loc><lastmod>${u.lastmod}</lastmod></url>`).join('\n') +
    '\n</urlset>\n';
  res.set('Cache-Control', 'public, max-age=0, s-maxage=3600, must-revalidate').type('application/xml').send(xml);
});
app.get('/:page', (req, res, next) => {
  const name = req.params.page;
  if (name === 'index' || name === '404' || !pages.has(name)) return next();
  sendPage(res, name);
});

app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders(res, filePath) {
      if (/\.(css|js)$/.test(filePath)) {
        res.set('Cache-Control', res.req.query.v ? YEAR : 'public, max-age=3600');
      } else if (/\.woff2$/.test(filePath)) {
        res.set('Cache-Control', YEAR);
      } else if (/\.(jpg|jpeg|png|webp|avif|svg|ico)$/.test(filePath)) {
        res.set('Cache-Control', 'public, max-age=2592000');
      }
    },
  })
);

app.use((req, res) => sendPage(res, '404', 404));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Gils Customs site running on http://localhost:${PORT}`));
}

module.exports = app;
