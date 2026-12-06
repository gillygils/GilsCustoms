'use strict';

// Login for the shop editor. There is one admin: the password is stored only
// as a scrypt hash in ADMIN_PASSWORD_HASH (set it with
// `npm run set-admin-password`). A session is a signed cookie; changing the
// password changes the signing key, which logs out every existing session.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SESSION_HOURS = 12;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const N = 32768;
  const r = 8;
  const p = 1;
  const hash = crypto.scryptSync(password, salt, 64, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' || typeof password !== 'string') return false;
  const [, N, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash, 'base64');
  let actual;
  try {
    actual = crypto.scryptSync(password, Buffer.from(salt, 'base64'), expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    });
  } catch (e) {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// The signing secret comes from SESSION_SECRET, or is generated once and kept
// in the data folder so sessions survive restarts.
function loadSecret(dataDir) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const file = path.join(dataDir, '.session-secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    const secret = crypto.randomBytes(32).toString('base64');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, secret + '\n', { mode: 0o600 });
    return secret;
  }
}

function createAuth({ dataDir, passwordHash, clientIp }) {
  const secret = loadSecret(dataDir);
  const enabled = Boolean(passwordHash);
  const key = crypto.createHmac('sha256', secret).update(String(passwordHash)).digest();

  function sign(payload) {
    return crypto.createHmac('sha256', key).update(payload).digest('base64url');
  }

  function cookieName(req) {
    // __Host- cookies must be Secure; plain http (local testing) uses a plain name.
    return req.secure ? '__Host-gc_admin' : 'gc_admin';
  }

  function readCookie(req, name) {
    const header = req.get('cookie') || '';
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
  }

  function isAdmin(req) {
    if (!enabled) return false;
    const value = readCookie(req, cookieName(req));
    const dot = value.lastIndexOf('.');
    if (dot < 1) return false;
    const payload = value.slice(0, dot);
    const given = Buffer.from(value.slice(dot + 1));
    const wanted = Buffer.from(sign(payload));
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return false;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return typeof data.exp === 'number' && data.exp > Date.now();
    } catch (e) {
      return false;
    }
  }

  function setSession(req, res) {
    const payload = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_HOURS * 3600 * 1000 })).toString('base64url');
    res.cookie(cookieName(req), `${payload}.${sign(payload)}`, {
      httpOnly: true,
      secure: req.secure,
      sameSite: 'strict',
      path: '/',
      maxAge: SESSION_HOURS * 3600 * 1000,
    });
  }

  function clearSession(req, res) {
    res.clearCookie(cookieName(req), { httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/' });
  }

  // Failed logins per IP; a success clears them.
  const failures = new Map();
  function tooManyAttempts(ip) {
    const now = Date.now();
    const recent = (failures.get(ip) || []).filter((t) => now - t < LOGIN_WINDOW_MS);
    failures.set(ip, recent);
    return recent.length >= LOGIN_MAX_ATTEMPTS;
  }
  function recordFailure(ip) {
    failures.set(ip, [...(failures.get(ip) || []), Date.now()]);
  }
  setInterval(() => {
    const now = Date.now();
    for (const [ip, times] of failures) if (times.every((t) => now - t >= LOGIN_WINDOW_MS)) failures.delete(ip);
  }, LOGIN_WINDOW_MS).unref();

  function tryLogin(req, password) {
    const ip = clientIp(req);
    if (!enabled) return { ok: false, status: 503, message: 'The shop editor is not set up yet.' };
    if (tooManyAttempts(ip)) {
      return { ok: false, status: 429, message: 'Too many attempts. Try again in 15 minutes.' };
    }
    if (!verifyPassword(password, passwordHash)) {
      recordFailure(ip);
      console.log(`[admin] failed login (${ip})`);
      return { ok: false, status: 401, message: 'Wrong password.' };
    }
    failures.delete(ip);
    console.log(`[admin] logged in (${ip})`);
    return { ok: true };
  }

  // Changes must come from this site itself (stops cross-site requests).
  function sameOrigin(req) {
    const source = req.get('origin') || req.get('referer');
    if (!source) return false;
    try {
      return new URL(source).host === req.get('host');
    } catch (e) {
      return false;
    }
  }

  // For the editor's API: must be logged in, and changes must come from this
  // site with the editor's own header.
  function guardApi(req, res, next) {
    res.set({ 'Cache-Control': 'no-store, private', 'X-Robots-Tag': 'noindex, nofollow' });
    if (!isAdmin(req)) return res.status(401).json({ ok: false, message: 'Please log in again.' });
    if (req.method !== 'GET' && (!sameOrigin(req) || req.get('x-gc-admin') !== '1')) {
      return res.status(403).json({ ok: false, message: 'Forbidden' });
    }
    next();
  }

  return { enabled, isAdmin, setSession, clearSession, tryLogin, sameOrigin, guardApi };
}

module.exports = { createAuth, hashPassword, verifyPassword, loadSecret };
