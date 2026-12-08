'use strict';

// Pages tab: for each page, whether it's in the menu and who can open it
// (everyone, nobody but you, or anyone with a password). The header menu and
// the footer's page list are rebuilt from these settings on every page.
//
// Optionally, saving purges Cloudflare's cache so changes show right away.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { hashPassword, verifyPassword } = require('./admin-auth');

// In menu order. "paths" are the addresses that belong to the page.
const PAGES = [
  { key: 'index', label: 'Home', path: '/', fixed: true, menu: true },
  { key: 'service', label: 'Services', path: '/service', menu: true },
  { key: 'pricing', label: 'Pricing', path: '/pricing', menu: false },
  { key: 'faq', label: 'FAQ', path: '/faq', menu: true },
  { key: 'shop', label: 'Shop', path: '/shop', prefix: '/shop/', menu: true },
  { key: 'reviews', label: 'Reviews', path: '/reviews', menu: true },
  { key: 'builds', label: 'Builds', path: '/builds', prefix: '/builds/', menu: false },
  { key: 'contact-us', label: 'Contact', path: '/contact-us', menu: false, footer: true },
  { key: 'privacy', label: 'Privacy', path: '/privacy', menu: false, footer: true },
];
const ACCESS = { public: 'Everyone', hidden: 'Hidden (only you)', locked: 'Password' };
const UNLOCK_DAYS = 30;
const CF_BASE = () => process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4';

function createPages({ dataDir, auth, shell, escapeHtml: esc, clientIp, secret }) {
  const file = path.join(dataDir, 'pages.json');
  let data = { pages: {}, cloudflare: { token: '', zoneId: '' } };
  try {
    data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[pages] pages.json could not be read: ${e.message}`);
  }
  const save = () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const conf = (key) => {
    const page = PAGES.find((p) => p.key === key);
    const c = data.pages[key] || {};
    return { menu: c.menu ?? page.menu, access: page.fixed ? 'public' : c.access || 'public', passwordHash: c.passwordHash || '', version: c.version || 0 };
  };
  const isPublic = (key) => conf(key).access === 'public';
  const pageFor = (urlPath) => PAGES.find((p) => urlPath === p.path || (p.prefix && urlPath.startsWith(p.prefix)));

  // ---- Menu and footer -------------------------------------------------------

  const link = (p, current) => `<li><a href="${p.path}"${p.key === current ? ' aria-current="page"' : ''}>${p.label}</a></li>`;
  function applyNav(html, current) {
    const shown = (p) => conf(p.key).access !== 'hidden';
    const menu = PAGES.filter((p) => shown(p) && conf(p.key).menu);
    const startHref = shown(PAGES.find((p) => p.key === 'contact-us')) ? '/contact-us' : '/pricing';
    const nav = `\n${menu.map((p) => `        ${link(p, current)}`).join('\n')}\n        <li><a class="btn btn-primary" href="${startHref}">Start a build</a></li>\n      `;
    const foot = PAGES.filter((p) => shown(p) && (conf(p.key).menu || p.footer));
    const footer = `\n${foot.map((p) => `            ${link(p)}`).join('\n')}\n          `;
    return html
      .replace(/(<ul class="nav-links" id="nav-links">)[\s\S]*?(<\/ul>)/, (m, a, b) => a + nav + b)
      .replace(/(<h4>Pages<\/h4>\s*<ul>)[\s\S]*?(<\/ul>)/, (m, a, b) => a + footer + b);
  }

  // ---- Unlocking a password page ------------------------------------------

  const key = crypto.createHmac('sha256', secret).update('page-unlock').digest();
  const sign = (v) => crypto.createHmac('sha256', key).update(v).digest('base64url');
  const cookieName = (k, req) => `${req.secure ? '__Host-' : ''}gc_page_${k.replace(/[^a-z]/g, '')}`;
  function readCookie(req, name) {
    for (const part of (req.get('cookie') || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  }
  // A new password (version) ends every earlier unlock.
  function unlocked(req, k) {
    const c = conf(k);
    const v = readCookie(req, cookieName(k, req));
    const [exp, sig] = v.split('.');
    if (!exp || !sig || Number(exp) < Date.now()) return false;
    const want = sign(`${k}|${c.version}|${exp}`);
    return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want));
  }

  const tries = new Map();
  setInterval(() => tries.clear(), 15 * 60 * 1000).unref();

  function lockPage(res, page, nextPath, message) {
    res
      .status(message ? 401 : 200)
      .set('Cache-Control', 'no-store, private')
      .set('X-Robots-Tag', 'noindex')
      .type('html')
      .send(
        shell({
          title: `${esc(page.label)} | Gils Customs`,
          description: 'This page is password protected.',
          noindex: true,
          body: `
    <section class="center-page">
      <div class="container" style="max-width:460px">
        <span class="eyebrow">Password protected</span>
        <h1>${esc(page.label)}</h1>
        <p class="lead">This page is private for now. Enter the password to continue.</p>
        <form class="form-card" method="post" action="/unlock" style="text-align:left">
          <input type="hidden" name="page" value="${esc(page.key)}">
          <input type="hidden" name="next" value="${esc(nextPath)}">
          <div class="field"><label for="unlock-pw">Password</label><input id="unlock-pw" name="password" type="password" required autofocus autocomplete="current-password"></div>
          ${message ? `<p class="form-status err">${esc(message)}</p>` : ''}
          <div class="form-actions"><button class="btn btn-primary" type="submit">Open page</button></div>
        </form>
        <p class="muted" style="margin-top:1.5rem"><a href="/">Back to the home page</a></p>
      </div>
    </section>`,
        })
      );
  }

  // Runs before the page routes: hidden pages 404, locked pages ask for the
  // password. Anything not public is never cached by Cloudflare, and you
  // (logged in to the editor) always see everything.
  function guard(sendNotFound) {
    return (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const page = pageFor(req.path);
      if (!page) return next();
      const c = conf(page.key);
      if (c.access === 'public') return next();
      const noStore = () => {
        const write = res.writeHead;
        res.writeHead = function (...args) {
          res.setHeader('Cache-Control', 'no-store, private');
          return write.apply(this, args);
        };
      };
      if (auth.isAdmin(req)) {
        noStore();
        return next();
      }
      if (c.access === 'hidden') return sendNotFound(res);
      if (unlocked(req, page.key)) {
        noStore();
        return next();
      }
      return lockPage(res, page, req.originalUrl);
    };
  }

  function mount(app) {
    app.post('/unlock', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
      const b = req.body || {};
      const page = PAGES.find((p) => p.key === b.page);
      if (!page || conf(page.key).access !== 'locked') return res.redirect(303, '/');
      // Only go back to a page on this site.
      const nextPath = typeof b.next === 'string' && /^\/(?!\/)/.test(b.next) ? b.next : page.path;
      const ip = clientIp(req);
      const n = (tries.get(ip) || 0) + 1;
      tries.set(ip, n);
      if (n > 10) return lockPage(res, page, nextPath, 'Too many tries. Please wait 15 minutes.');
      const c = conf(page.key);
      if (!verifyPassword(String(b.password || ''), c.passwordHash)) return lockPage(res, page, nextPath, "That password isn't right.");
      const exp = Date.now() + UNLOCK_DAYS * 86400 * 1000;
      res.cookie(cookieName(page.key, req), `${exp}.${sign(`${page.key}|${c.version}|${exp}`)}`, {
        httpOnly: true,
        secure: req.secure,
        sameSite: 'lax',
        path: '/',
        maxAge: UNLOCK_DAYS * 86400 * 1000,
      });
      res.redirect(303, nextPath);
    });

    // ---- Editor API -----------------------------------------------------------
    const api = express.Router();
    api.use(auth.guardApi);
    api.use(express.json({ limit: '20kb' }));
    const forEditor = () => ({
      pages: PAGES.map((p) => {
        const c = conf(p.key);
        return { key: p.key, label: p.label, path: p.path, fixed: Boolean(p.fixed), menu: c.menu, access: c.access, hasPassword: Boolean(c.passwordHash) };
      }),
      access: ACCESS,
      cloudflare: { zoneId: data.cloudflare.zoneId, tokenSaved: data.cloudflare.token ? `…${data.cloudflare.token.slice(-4)}` : '' },
    });
    api.get('/', (req, res) => res.json({ ok: true, ...forEditor() }));

    async function purge() {
      const { token, zoneId } = data.cloudflare;
      if (!token || !zoneId) return { ok: false, message: '' };
      try {
        const r = await fetch(`${CF_BASE()}/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ purge_everything: true }),
          signal: AbortSignal.timeout(15000),
        });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.success) return { ok: true, message: 'Cloudflare cache cleared, so it shows right away.' };
        return { ok: false, message: `Saved, but Cloudflare didn't clear its cache: ${(j.errors && j.errors[0] && j.errors[0].message) || `HTTP ${r.status}`}. Purge it in Cloudflare.` };
      } catch (e) {
        return { ok: false, message: `Saved, but Cloudflare couldn't be reached (${e.message}). Purge it in Cloudflare.` };
      }
    }

    api.put('/', async (req, res) => {
      const b = req.body || {};
      const next = structuredClone(data);
      const errors = [];
      for (const p of PAGES) {
        const want = (b.pages || {})[p.key];
        if (!want) continue;
        const cur = conf(p.key);
        const c = { ...(next.pages[p.key] || {}) };
        c.menu = Boolean(want.menu);
        if (!p.fixed && ACCESS[want.access]) c.access = want.access;
        if (typeof want.password === 'string' && want.password) {
          if (want.password.length < 4) errors.push(`The password for ${p.label} should be at least 4 characters.`);
          else {
            c.passwordHash = hashPassword(want.password);
            c.version = cur.version + 1;
          }
        }
        if (c.access === 'locked' && !c.passwordHash) errors.push(`Set a password for ${p.label}, or choose another option.`);
        next.pages[p.key] = c;
      }
      if (b.cloudflare) {
        if (typeof b.cloudflare.zoneId === 'string') next.cloudflare.zoneId = b.cloudflare.zoneId.trim().slice(0, 64);
        if (b.cloudflare.token === 'clear') next.cloudflare.token = '';
        else if (typeof b.cloudflare.token === 'string' && b.cloudflare.token.trim()) next.cloudflare.token = b.cloudflare.token.trim().slice(0, 200);
      }
      if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
      data = next;
      save();
      const purged = await purge();
      res.json({
        ok: true,
        ...forEditor(),
        message: purged.ok ? `Saved. ${purged.message}` : purged.message || 'Saved. Purge the Cloudflare cache (or wait up to an hour) for visitors to see it.',
      });
    });

    api.post('/purge', async (req, res) => {
      const r = await purge();
      res.status(r.ok ? 200 : 400).json({ ok: r.ok, message: r.message || 'Add your Cloudflare API token and Zone ID first.' });
    });

    app.use('/api/admin/pages', api);
  }

  return { applyNav, guard, mount, isPublic, PAGES };
}

module.exports = { createPages, PAGES };
