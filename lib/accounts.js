'use strict';

// Customer accounts without passwords: a customer types their email, gets a
// 6-digit code, and enters it to sign in. Orders are matched by email, so
// anything bought as a guest shows up once they sign in with that email.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const SESSION_DAYS = 30;
const CODE_MINUTES = 15;
const CODE_TRIES = 5;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createAccounts({ dataDir, secret, clean, EMAIL_RE, US_STATES }) {
  const file = path.join(dataDir, 'customers.json');
  let customers = {};
  try {
    customers = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[accounts] customers.json could not be read: ${e.message}`);
  }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(customers, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  const key = crypto.createHmac('sha256', secret).update('customer-session').digest();
  const sign = (payload) => crypto.createHmac('sha256', key).update(payload).digest('base64url');
  const cookieName = (req) => (req.secure ? '__Host-gc_account' : 'gc_account');

  function readCookie(req, name) {
    for (const part of (req.get('cookie') || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  }

  // The signed-in customer's email, or ''.
  function current(req) {
    const value = readCookie(req, cookieName(req));
    const dot = value.lastIndexOf('.');
    if (dot < 1) return '';
    const payload = value.slice(0, dot);
    const given = Buffer.from(value.slice(dot + 1));
    const wanted = Buffer.from(sign(payload));
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return '';
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const c = customers[data.e];
      // Signing out everywhere bumps the version and ends old sessions.
      if (!c || data.exp < Date.now() || data.v !== (c.version || 0)) return '';
      return data.e;
    } catch (e) {
      return '';
    }
  }

  function setSession(req, res, email) {
    const exp = Date.now() + SESSION_DAYS * 86400 * 1000;
    const payload = Buffer.from(JSON.stringify({ e: email, exp, v: customers[email].version || 0 })).toString('base64url');
    res.cookie(cookieName(req), `${payload}.${sign(payload)}`, {
      httpOnly: true,
      secure: req.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: SESSION_DAYS * 86400 * 1000,
    });
  }
  function clearSession(req, res) {
    res.clearCookie(cookieName(req), { httpOnly: true, secure: req.secure, sameSite: 'lax', path: '/' });
  }

  const profile = (email) => {
    const c = customers[email];
    return c ? { email, name: c.name || '', phone: c.phone || '', address: c.address || null } : null;
  };

  function cleanAddress(a) {
    if (!a || typeof a !== 'object') return null;
    const out = {
      street1: clean(a.street1, 100),
      street2: clean(a.street2, 100),
      city: clean(a.city, 60),
      state: String(a.state || '').toUpperCase(),
      zip: String(a.zip || '').trim(),
    };
    if (!out.street1 || !out.city || !US_STATES[out.state] || !/^\d{5}(-\d{4})?$/.test(out.zip)) return null;
    return out;
  }

  // Remembers the latest name / phone / address for next time.
  function saveProfile(email, { name, phone, address }) {
    const c = customers[email];
    if (!c) return;
    if (name) c.name = clean(name, 100);
    if (phone !== undefined) c.phone = clean(phone, 40);
    const a = cleanAddress(address);
    if (a) c.address = a;
    save();
  }

  // ---- Sign-in codes --------------------------------------------------------

  const codes = new Map(); // email -> { hash, exp, tries }
  const hits = new Map(); // key -> timestamps
  function limited(k, max, windowMs) {
    const now = Date.now();
    const recent = (hits.get(k) || []).filter((t) => now - t < windowMs);
    recent.push(now);
    hits.set(k, recent);
    return recent.length > max;
  }
  setInterval(() => {
    const now = Date.now();
    for (const [k, c] of codes) if (c.exp < now) codes.delete(k);
    for (const [k, t] of hits) if (t.every((x) => now - x > 3600 * 1000)) hits.delete(k);
  }, 10 * 60 * 1000).unref();

  function mount(app, { orders, clientIp, sameOrigin, mail, publicOrder, receipt }) {
    const api = express.Router();
    api.use((req, res, next) => {
      res.set('Cache-Control', 'no-store, private');
      // Changes must come from this site's own pages (no cross-site posts).
      if (req.method !== 'GET' && (!sameOrigin(req) || !req.is('application/json'))) {
        return res.status(403).json({ ok: false, message: 'Forbidden' });
      }
      next();
    });
    api.use(express.json({ limit: '10kb' }));

    api.post('/code', async (req, res) => {
      const email = String((req.body || {}).email || '').trim().toLowerCase().slice(0, 200);
      if (!EMAIL_RE.test(email)) return res.status(400).json({ ok: false, message: 'Enter a valid email address.' });
      if (limited(`ip:${clientIp(req)}`, 6, 15 * 60 * 1000) || limited(`email:${email}`, 3, 15 * 60 * 1000)) {
        return res.status(429).json({ ok: false, message: 'Too many codes requested. Please wait a few minutes and try again.' });
      }
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      codes.set(email, { hash: sha(`${email}:${code}`), exp: Date.now() + CODE_MINUTES * 60 * 1000, tries: 0 });
      if (!mail.transporter) {
        console.warn(`[accounts] SMTP is not set up, so the sign-in code for ${email} is ${code}`);
      } else {
        try {
          await mail.transporter.sendMail({
            from: { name: 'Gils Customs', address: mail.MAIL_FROM },
            to: email,
            subject: `${code} is your Gils Customs sign-in code`,
            text: `Your sign-in code is ${code}\n\nIt works for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.\n\n- Gils Customs`,
          });
        } catch (e) {
          console.error('[accounts] code email failed', e.message);
          return res.status(502).json({ ok: false, message: "Couldn't send the email right now. Please try again in a minute." });
        }
      }
      res.json({ ok: true });
    });

    api.post('/verify', (req, res) => {
      const email = String((req.body || {}).email || '').trim().toLowerCase();
      const code = String((req.body || {}).code || '').replace(/\D/g, '');
      const entry = codes.get(email);
      if (!entry || entry.exp < Date.now()) return res.status(400).json({ ok: false, message: 'That code expired. Ask for a new one.' });
      entry.tries += 1;
      const given = Buffer.from(sha(`${email}:${code}`));
      if (!crypto.timingSafeEqual(given, Buffer.from(entry.hash))) {
        if (entry.tries >= CODE_TRIES) codes.delete(email);
        return res.status(400).json({ ok: false, message: entry.tries >= CODE_TRIES ? 'Too many wrong tries. Ask for a new code.' : "That code doesn't match. Check the email and try again." });
      }
      codes.delete(email);
      if (!customers[email]) customers[email] = { createdAt: new Date().toISOString(), version: 0 };
      customers[email].lastSignIn = new Date().toISOString();
      save();
      setSession(req, res, email);
      res.json({ ok: true });
    });

    api.post('/logout', (req, res) => {
      const email = current(req);
      if (email && req.body && req.body.everywhere) {
        customers[email].version = (customers[email].version || 0) + 1;
        save();
      }
      clearSession(req, res);
      res.json({ ok: true });
    });

    api.get('/', (req, res) => {
      const email = current(req);
      if (!email) return res.json({ ok: true, signedIn: false });
      const mine = orders
        .all()
        .filter((o) => o.buyer.email.toLowerCase() === email)
        .map(publicOrder);
      res.json({ ok: true, signedIn: true, profile: profile(email), orders: mine });
    });

    // PDF receipt for one of your own orders.
    api.get('/orders/:number/receipt.pdf', async (req, res) => {
      const email = current(req);
      if (!email) return res.status(401).json({ ok: false, message: 'Please sign in again.' });
      const order = orders.all().find((o) => String(o.number) === req.params.number && o.buyer.email.toLowerCase() === email);
      if (!order) return res.status(404).json({ ok: false, message: 'Order not found.' });
      const { name, pdf } = await receipt(order, req);
      res.type('pdf').set('Content-Disposition', `inline; filename="${name}"`).send(pdf);
    });

    api.put('/profile', (req, res) => {
      const email = current(req);
      if (!email) return res.status(401).json({ ok: false, message: 'Please sign in again.' });
      const b = req.body || {};
      if (b.address && !cleanAddress(b.address)) return res.status(400).json({ ok: false, message: 'Check the address: street, city, state and a 5-digit ZIP are needed.' });
      saveProfile(email, { name: b.name, phone: b.phone, address: b.address });
      res.json({ ok: true, profile: profile(email) });
    });

    app.use('/api/account', api);
  }

  return { current, profile, saveProfile, mount };
}

module.exports = { createAccounts };
