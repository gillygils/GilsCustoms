'use strict';

// Online checkout for the cart: live shipping rates from Shippo, sales
// tax from the rates set in the editor, payment with PayPal or Venmo, then a
// shipping label bought automatically and emailed to you.
//
// Every amount is worked out here on the server; the browser only ever sends
// a quote id and the shipping option it picked.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { US_STATES } = require('./settings');
const { receiptPdf } = require('./receipt-pdf');

const QUOTE_MINUTES = 30;
const PAYPAL_BASES = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' };
const SHIPPO_BASE = process.env.SHIPPO_API_BASE || 'https://api.goshippo.com';
const ORDER_STATUSES = {
  paid: 'Paid, label not bought',
  label: 'Label ready',
  'label-failed': 'Label failed',
  pending: 'Payment pending',
  shipped: 'Shipped',
  refunded: 'Refunded',
};

const usd = (cents) => (cents / 100).toFixed(2);
const money = (cents) => '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------------------------------------------------------------------------
// PayPal and Shippo
// ---------------------------------------------------------------------------

function createPayPal(settings) {
  let token = null;
  const base = () => process.env.PAYPAL_API_BASE || PAYPAL_BASES[settings.get().paypal.mode] || PAYPAL_BASES.sandbox;
  async function accessToken(force) {
    if (!force && token && token.expires > Date.now() && token.key === settings.get().paypal.clientId + base()) return token.value;
    const { clientId, secret } = settings.get().paypal;
    const res = await fetch(`${base()}/v1/oauth2/token`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw new Error(data.error_description || `PayPal login failed (HTTP ${res.status})`);
    token = { value: data.access_token, expires: Date.now() + (data.expires_in - 120) * 1000, key: clientId + base() };
    return token.value;
  }
  async function call(method, url, body, headers = {}) {
    const res = await fetch(base() + url, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = (data.details && data.details[0] && (data.details[0].description || data.details[0].issue)) || data.message;
      const err = new Error(detail || `PayPal error (HTTP ${res.status})`);
      err.status = res.status;
      err.issue = data.details && data.details[0] && data.details[0].issue;
      throw err;
    }
    return data;
  }
  return { accessToken, call };
}

function createShippo(settings) {
  async function call(method, url, body) {
    const res = await fetch(SHIPPO_BASE + url, {
      method,
      headers: { Authorization: `ShippoToken ${settings.get().shippo.key}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.detail || (data.messages && data.messages[0] && data.messages[0].text)) || `Shippo error (HTTP ${res.status})`);
    return data;
  }
  function addressFrom() {
    const f = settings.get().shipFrom;
    return { name: f.name, street1: f.street1, street2: f.street2, city: f.city, state: f.state, zip: f.zip, country: 'US', phone: f.phone, email: f.email };
  }
  // Rates for one parcel, cheapest first, one per carrier service.
  async function rates(to, parcel) {
    const shipment = await call('POST', '/shipments/', {
      address_from: addressFrom(),
      address_to: { ...to, country: 'US' },
      parcels: [{ ...Object.fromEntries(Object.entries(parcel).map(([k, v]) => [k, String(v)])), distance_unit: 'in', mass_unit: 'oz' }],
      async: false,
    });
    const seen = new Set();
    return (shipment.rates || [])
      .filter((r) => r.currency === 'USD' && Number(r.amount) > 0)
      .sort((a, b) => Number(a.amount) - Number(b.amount))
      .filter((r) => {
        const key = `${r.provider}|${r.servicelevel && r.servicelevel.token}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((r) => ({
        rateId: r.object_id,
        token: r.servicelevel && r.servicelevel.token,
        label: `${r.provider} ${(r.servicelevel && r.servicelevel.name) || ''}`.trim(),
        days: r.estimated_days || null,
        cents: Math.round(Number(r.amount) * 100),
      }));
  }
  async function buyLabel(rateId) {
    const t = await call('POST', '/transactions/', { rate: rateId, label_file_type: 'PDF_4x6', async: false });
    if (t.status !== 'SUCCESS') throw new Error((t.messages && t.messages[0] && t.messages[0].text) || 'Shippo could not buy the label');
    return { transactionId: t.object_id, url: t.label_url, tracking: t.tracking_number, trackingUrl: t.tracking_url_provider };
  }
  return { call, rates, buyLabel };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

function createOrders(dir) {
  const file = path.join(dir, 'orders.json');
  let orders = [];
  try {
    orders = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`[checkout] orders.json could not be read (${e.message}); moved it to ${aside}`);
    }
  }
  function save() {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(orders, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }
  return {
    all: () => orders,
    get: (id) => orders.find((o) => o.id === id),
    byPayPal: (paypalOrderId) => orders.find((o) => o.paypal.orderId === paypalOrderId),
    create(data) {
      const number = 1001 + orders.length;
      const order = { id: `o_${crypto.randomBytes(5).toString('hex')}`, number, createdAt: new Date().toISOString(), ...data };
      orders.unshift(order);
      save();
      return order;
    },
    update(id, data) {
      const order = orders.find((o) => o.id === id);
      Object.assign(order, data, { updatedAt: new Date().toISOString() });
      save();
      return order;
    },
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function mountCheckout(app, deps) {
  const { dataDir, auth, settings, shop, accounts, shell, clean, clientIp, escapeHtml: esc, mail, EMAIL_RE } = deps;
  const paypal = createPayPal(settings);
  const shippo = createShippo(settings);
  const orders = createOrders(path.join(dataDir, 'shop'));
  const quotes = new Map();
  setInterval(() => {
    const cutoff = Date.now() - QUOTE_MINUTES * 60 * 1000;
    for (const [id, q] of quotes) if (q.createdAt < cutoff) quotes.delete(id);
  }, 5 * 60 * 1000).unref();

  // Separate, looser limit than forms: people may re-quote a few times.
  const quoteHits = new Map();
  function tooManyQuotes(ip) {
    const now = Date.now();
    const recent = (quoteHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    recent.push(now);
    quoteHits.set(ip, recent);
    return recent.length > 20;
  }

  const ready = () => settings.paypalReady() && settings.shippoReady();
  // In PayPal sandbox (test) mode, checkout is only offered to you while you're
  // logged in to the editor; customers keep seeing "Request to buy".
  const sandbox = () => settings.get().paypal.mode !== 'live';
  const readyFor = (req) => ready() && (!sandbox() || auth.isAdmin(req));
  const json = (res, status, body) => res.status(status).json({ ok: status < 400, ...body });
  const shopApi = express.Router();
  shopApi.use(express.json({ limit: '20kb' }));

  // The cart as the browser sent it -> checked line items, or a message.
  // A product + option from the browser -> { p, u } or null. Products without
  // options use variant ''.
  const lookup = (product, variant) => {
    const p = shop.store.get(String(product || ''));
    if (!p) return null;
    const u = shop.unitOf(p, variant || '');
    return u ? { p, u } : null;
  };

  function checkCart(raw) {
    if (!Array.isArray(raw) || !raw.length) return { error: 'Your cart is empty.' };
    if (raw.length > 20) return { error: 'That is too many different items for one order.' };
    const byKey = new Map();
    for (const r of raw) {
      const key = `${String((r && r.product) || '')}|${String((r && r.variant) || '')}`;
      const qty = Number(r && r.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) return { error: 'Check the quantities in your cart.' };
      byKey.set(key, (byKey.get(key) || 0) + qty);
    }
    const items = [];
    for (const [key, qty] of byKey) {
      const [id, variant] = key.split('|');
      const found = lookup(id, variant);
      if (!found || !shop.unitCanCheckout(found.p, found.u)) {
        const name = found ? shop.unitName(found.p, found.u) : 'an item in your cart';
        return { error: `Sorry, ${name} is no longer available to buy online. Remove it to continue.` };
      }
      const max = shop.unitMaxQty(found.u);
      if (qty > max) return { error: `Only ${max} of ${shop.unitName(found.p, found.u)} can be bought at once.` };
      items.push({ ...found, qty });
    }
    return { items };
  }
  // Everything ships in one box: the biggest footprint, stacked heights.
  const parcelFor = (items) => ({
    length: Math.max(...items.map((i) => i.u.box.length)),
    width: Math.max(...items.map((i) => i.u.box.width)),
    height: Math.round(items.reduce((sum, i) => sum + i.u.box.height * i.qty, 0) * 10) / 10,
    weight: Math.round(items.reduce((sum, i) => sum + i.u.weightOz * i.qty, 0) * 10) / 10,
  });
  const stillAvailable = (q) =>
    q.items.every((it) => {
      const found = lookup(it.id, it.variant);
      return found && shop.unitCanCheckout(found.p, found.u) && it.qty <= shop.unitMaxQty(found.u);
    });
  const summary = (items) => items.map((i) => `${i.name}${i.qty > 1 ? ` x${i.qty}` : ''}`).join(', ');

  // Item details for the cart page (prices, photos, what can still be bought).
  shopApi.post('/cart', (req, res) => {
    const raw = Array.isArray((req.body || {}).items) ? req.body.items.slice(0, 20) : [];
    const lines = raw.map((r) => {
      const product = String((r && r.product) || '');
      const variant = String((r && r.variant) || '');
      const found = lookup(product, variant);
      if (!found || found.p.status === 'hidden') return { product, variant, gone: true };
      const { p, u } = found;
      return {
        product: p.id,
        variant: u.id,
        name: p.name,
        option: u.name,
        url: `/shop/${encodeURIComponent(p.slug)}`,
        thumb: p.images[0] ? `/media/shop/${encodeURIComponent(p.images[0].thumb)}` : '',
        priceCents: u.priceCents,
        maxQty: shop.unitMaxQty(u),
        available: shop.unitCanCheckout(p, u),
        soldOut: !shop.unitCanBuy(p, u),
      };
    });
    const who = accounts.current(req);
    json(res, 200, {
      lines,
      checkout: readyFor(req) ? { clientId: settings.get().paypal.clientId, sandbox: sandbox() } : null,
      profile: who ? accounts.profile(who) : null,
      states: US_STATES,
    });
  });

  shopApi.post('/quote', async (req, res) => {
    if (!readyFor(req)) return json(res, 503, { message: 'Online checkout is not available right now. Please send a request instead.' });
    if (tooManyQuotes(clientIp(req))) return json(res, 429, { message: 'Too many tries. Please wait a few minutes.' });
    const b = req.body || {};
    const cart = checkCart(b.items);
    if (cart.error) return json(res, 409, { message: cart.error });
    const buyer = { name: clean(b.name, 100), email: clean(b.email, 200), phone: clean(b.phone, 40) };
    const to = {
      name: buyer.name,
      street1: clean(b.street1, 100),
      street2: clean(b.street2, 100),
      city: clean(b.city, 60),
      state: String(b.state || '').toUpperCase(),
      zip: String(b.zip || '').trim(),
      phone: buyer.phone,
      email: buyer.email,
    };
    if (!buyer.name) return json(res, 400, { message: 'Enter your name.' });
    if (!EMAIL_RE.test(buyer.email)) return json(res, 400, { message: 'Enter a valid email address.' });
    if (!to.street1 || !to.city) return json(res, 400, { message: 'Enter your street address and city.' });
    if (!US_STATES[to.state]) return json(res, 400, { message: 'Choose your state.' });
    if (!/^\d{5}(-\d{4})?$/.test(to.zip)) return json(res, 400, { message: 'Enter a 5-digit ZIP code.' });

    const parcel = parcelFor(cart.items);
    let options;
    try {
      options = await shippo.rates(to, parcel);
    } catch (e) {
      console.error('[checkout] shipping rates failed', e.message);
      return json(res, 502, { message: "Couldn't get shipping rates for that address. Please check it, or send a request instead." });
    }
    if (!options.length) return json(res, 422, { message: 'No shipping options were found for that address. Please check it, or send a request instead.' });

    const subtotal = cart.items.reduce((sum, i) => sum + i.u.priceCents * i.qty, 0);
    const tax = settings.taxFor(to.state);
    const priced = options.slice(0, 4).map((o, i) => {
      const taxCents = Math.round(((subtotal + (tax.shipping ? o.cents : 0)) * tax.rate) / 100);
      return { ...o, id: String(i), taxCents, totalCents: subtotal + o.cents + taxCents };
    });
    const quote = {
      id: crypto.randomBytes(12).toString('hex'),
      createdAt: Date.now(),
      items: cart.items.map(({ p, u, qty }) => ({ id: p.id, variant: u.id, name: shop.unitName(p, u), slug: p.slug, priceCents: u.priceCents, qty })),
      parcel,
      customer: accounts.current(req),
      buyer,
      to,
      subtotal,
      taxRate: tax.rate,
      options: priced,
    };
    quotes.set(quote.id, quote);
    json(res, 200, {
      quote: quote.id,
      subtotalCents: subtotal,
      taxRate: tax.rate,
      state: US_STATES[to.state],
      options: priced.map((o) => ({ id: o.id, label: o.label, days: o.days, shippingCents: o.cents, taxCents: o.taxCents, totalCents: o.totalCents })),
    });
  });

  shopApi.post('/paypal/order', async (req, res) => {
    const q = quotes.get(String((req.body || {}).quote || ''));
    if (!q) return json(res, 410, { message: 'Your quote expired. Please get shipping & tax again.' });
    const o = q.options.find((x) => x.id === String(req.body.option));
    if (!o) return json(res, 400, { message: 'Choose a shipping option.' });
    if (!stillAvailable(q)) return json(res, 409, { message: 'Sorry, something in your cart just sold out. Refresh the cart to see what changed.' });
    try {
      const order = await paypal.call('POST', '/v2/checkout/orders', {
        intent: 'CAPTURE',
        purchase_units: [
          {
            custom_id: q.id,
            description: summary(q.items).slice(0, 127),
            amount: {
              currency_code: 'USD',
              value: usd(o.totalCents),
              breakdown: {
                item_total: { currency_code: 'USD', value: usd(q.subtotal) },
                shipping: { currency_code: 'USD', value: usd(o.cents) },
                tax_total: { currency_code: 'USD', value: usd(o.taxCents) },
              },
            },
            shipping: {
              name: { full_name: q.to.name },
              address: {
                address_line_1: q.to.street1,
                address_line_2: q.to.street2 || undefined,
                admin_area_2: q.to.city,
                admin_area_1: q.to.state,
                postal_code: q.to.zip,
                country_code: 'US',
              },
            },
          },
        ],
        application_context: { brand_name: 'Gils Customs', shipping_preference: 'SET_PROVIDED_ADDRESS', user_action: 'PAY_NOW' },
      });
      q.paypalOrderId = order.id;
      q.option = o.id;
      json(res, 200, { id: order.id });
    } catch (e) {
      console.error('[checkout] PayPal order failed', e.message);
      json(res, 502, { message: "PayPal couldn't start the payment. Please try again." });
    }
  });

  shopApi.post('/paypal/capture', async (req, res) => {
    const paypalOrderId = String((req.body || {}).id || '');
    const existing = orders.byPayPal(paypalOrderId);
    if (existing) return json(res, 200, { number: existing.number, email: existing.buyer.email, order: publicOrder(existing) });
    const q = [...quotes.values()].find((x) => x.paypalOrderId === paypalOrderId);
    if (!q) return json(res, 410, { message: 'Your checkout expired before payment. You have not been charged.' });
    if (q.capturing) return json(res, 409, { message: 'Your payment is already being processed.' });
    const o = q.options.find((x) => x.id === q.option);
    if (!stillAvailable(q)) {
      return json(res, 409, { message: 'Sorry, something in your cart sold out before payment went through. You have not been charged.' });
    }
    q.capturing = true;
    q.attempts = (q.attempts || 0) + 1;
    let capture;
    try {
      capture = await paypal.call('POST', `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, null, { 'PayPal-Request-Id': `capture-${q.id}-${q.attempts}` });
    } catch (e) {
      q.capturing = false;
      console.error('[checkout] PayPal capture failed', e.message);
      if (e.issue === 'INSTRUMENT_DECLINED') return json(res, 422, { message: 'That payment method was declined. Please try another.', retry: true });
      return json(res, 502, { message: "The payment didn't go through. You have not been charged; please try again." });
    }
    const cap = capture.purchase_units && capture.purchase_units[0] && capture.purchase_units[0].payments && capture.purchase_units[0].payments.captures && capture.purchase_units[0].payments.captures[0];
    const paid = cap && cap.custom_id === q.id && cap.amount && cap.amount.value === usd(o.totalCents) && ['COMPLETED', 'PENDING'].includes(cap.status);
    if (!paid) {
      console.error('[checkout] capture did not match the quote', JSON.stringify(cap || capture).slice(0, 500));
      return json(res, 502, { message: 'Something went wrong confirming your payment. Please email ' + mail.MAIL_TO + ' and I will sort it out.' });
    }

    for (const it of q.items) {
      const p = shop.store.get(it.id);
      if (!p) continue;
      if (it.variant) {
        const variants = p.variants.map((v) => (v.id === it.variant && v.stock !== null ? { ...v, stock: Math.max(0, v.stock - it.qty) } : v));
        shop.store.update(p.id, { variants });
      } else if (p.stock !== null) {
        shop.store.update(p.id, { stock: Math.max(0, p.stock - it.qty) });
      }
    }
    const order = orders.create({
      status: cap.status === 'PENDING' ? 'pending' : 'paid',
      items: q.items,
      parcel: q.parcel,
      buyer: q.buyer,
      to: q.to,
      subtotalCents: q.subtotal,
      shipping: { label: o.label, days: o.days, cents: o.cents, rateId: o.rateId, token: o.token },
      taxRate: q.taxRate,
      taxCents: o.taxCents,
      totalCents: o.totalCents,
      paypal: { orderId: paypalOrderId, captureId: cap.id, payer: (capture.payer && capture.payer.email_address) || '', status: cap.status },
      label: null,
    });
    quotes.delete(q.id);
    if (q.customer) accounts.saveProfile(q.customer, { name: q.buyer.name, phone: q.buyer.phone, address: q.to });
    console.log(`[checkout] order #${order.number} paid: ${summary(q.items)}, ${money(o.totalCents)}`);
    json(res, 200, { number: order.number, email: order.buyer.email, order: publicOrder(order) });

    // After answering the buyer: buy the label, then send the emails.
    if (order.status === 'paid' && settings.get().autoLabel) await purchaseLabel(order);
    notify(order, req).catch((e) => console.error('[checkout] order emails failed', e.message));
  });

  app.use('/api/shop', shopApi);

  async function purchaseLabel(order) {
    try {
      let label;
      try {
        label = await shippo.buyLabel(order.shipping.rateId);
      } catch (e) {
        // Rates expire; get fresh ones for the same address and service.
        const fresh = await shippo.rates(order.to, order.parcel);
        const same = fresh.find((r) => r.token === order.shipping.token);
        if (!same) throw e;
        label = await shippo.buyLabel(same.rateId);
      }
      return orders.update(order.id, { status: 'label', label });
    } catch (e) {
      console.error(`[checkout] label for order #${order.number} failed`, e.message);
      return orders.update(order.id, { status: 'label-failed', label: { error: e.message } });
    }
  }

  function addressLines(to) {
    return [to.name, to.street1, to.street2, `${to.city}, ${to.state} ${to.zip}`].filter(Boolean);
  }

  const siteOf = (req) => `${req.protocol}://${req.get('host')}`;
  const orderLines = (order) => [
    ...order.items.map((i) => `${i.name} x${i.qty}: ${money(i.priceCents * i.qty)}`),
    `Subtotal: ${money(order.subtotalCents)}`,
    `Shipping (${order.shipping.label}): ${money(order.shipping.cents)}`,
    `Sales tax${order.taxRate ? ` (${order.taxRate}%)` : ''}: ${money(order.taxCents)}`,
    `Total paid: ${money(order.totalCents)}`,
  ];

  const pdfFor = (order, site) => receiptPdf(order, { email: mail.MAIL_TO, site: site.replace(/^https?:\/\//, '') });
  const pdfName = (order) => `Gils_Customs_Receipt_${order.number}.pdf`;

  // The customer's email: a short thank-you, with the PDF receipt attached
  // (the receipt has all the order details).
  async function sendReceipt(order, site) {
    if (!mail.transporter) throw new Error('Email (SMTP) is not set up on the server.');
    const first = order.buyer.name.split(/\s+/)[0] || order.buyer.name;
    const tracking = order.label && order.label.tracking ? order.label : null;
    const host = site.replace(/^https?:\/\//, '');
    const p = (inner, extra = '') => `<p style="margin:0 0 16px;line-height:1.6;${extra}">${inner}</p>`;
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#111827;font-size:15px;max-width:560px;margin:0 auto;padding:16px">
  <h1 style="font-size:22px;margin:0 0 16px">Thank you, ${esc(first)}!</h1>
  ${p('Thank you so much for your order. Gils Customs is a small one-person shop, so every order really means a lot. I appreciate you supporting it.')}
  ${p(`Your receipt for order <strong>#${order.number}</strong> is attached as a PDF.`)}
  ${p(
    tracking
      ? `Your tracking number is ${tracking.trackingUrl ? `<a href="${esc(tracking.trackingUrl)}">${esc(tracking.tracking)}</a>` : esc(tracking.tracking)}. It starts updating once the package is dropped off.`
      : "I'll email you a tracking number as soon as it ships."
  )}
  ${p(`You can check on your order any time at <a href="${site}/account">${esc(host)}/account</a>. Just sign in with this email.`)}
  ${p('Questions about anything? Just reply to this email.')}
  ${p('Thanks again,<br>David<br>Gils Customs', 'margin:24px 0 0')}
</div>`;
    await mail.transporter.sendMail({
      from: { name: 'Gils Customs', address: mail.MAIL_FROM },
      to: order.buyer.email,
      replyTo: mail.MAIL_TO,
      subject: `Thank you for your order! (#${order.number})`,
      attachments: [{ filename: pdfName(order), content: await pdfFor(order, site), contentType: 'application/pdf' }],
      text:
        `Hi ${first},\n\n` +
        'Thank you so much for your order. Gils Customs is a small one-person shop, so every order really means a lot. I appreciate you supporting it.\n\n' +
        `Your receipt for order #${order.number} is attached as a PDF.\n\n` +
        (tracking
          ? `Your tracking number is ${tracking.tracking}${tracking.trackingUrl ? ` (${tracking.trackingUrl})` : ''}. It starts updating once the package is dropped off.\n\n`
          : "I'll email you a tracking number as soon as it ships.\n\n") +
        `You can check on your order any time at ${site}/account. Just sign in with this email.\n\n` +
        'Questions about anything? Just reply to this email.\n\nThanks again,\nDavid\nGils Customs',
      html,
    });
  }

  // Your copy: the order, the address, and the label PDF attached.
  async function sendShopEmail(order, site) {
    if (!mail.transporter) return;
    const attachments = [];
    try {
      attachments.push({ filename: pdfName(order), content: await pdfFor(order, site), contentType: 'application/pdf' });
    } catch (e) {
      console.error('[checkout] receipt PDF failed', e.message);
    }
    if (order.label && order.label.url) {
      try {
        const pdf = await fetch(order.label.url, { signal: AbortSignal.timeout(20000) });
        if (pdf.ok) attachments.push({ filename: `label-order-${order.number}.pdf`, content: Buffer.from(await pdf.arrayBuffer()), contentType: 'application/pdf' });
      } catch (e) {
        console.error('[checkout] could not download the label to attach it', e.message);
      }
    }
    const labelNote =
      order.status === 'label'
        ? `Shipping label attached${order.label.tracking ? ` (tracking ${order.label.tracking})` : ''}. Label link: ${order.label.url}`
        : order.status === 'label-failed'
          ? `The shipping label could NOT be bought automatically (${order.label.error}). Retry from the editor: ${site}/admin#orders`
          : order.status === 'pending'
            ? 'PayPal marked this payment as PENDING. Wait for it to clear in PayPal before shipping.'
            : `Buy the label from the editor: ${site}/admin#orders`;
    await mail.transporter.sendMail({
      from: { name: 'Gils Customs Website', address: mail.MAIL_FROM },
      to: mail.MAIL_TO,
      replyTo: { name: order.buyer.name, address: order.buyer.email },
      subject: `New order #${order.number}: ${summary(order.items)} (${money(order.totalCents)})`.slice(0, 200),
      text:
        `${orderLines(order).join('\n')}\n\nShip to:\n${addressLines(order.to).join('\n')}\n` +
        `Email: ${order.buyer.email}${order.buyer.phone ? `\nPhone: ${order.buyer.phone}` : ''}\n\n${labelNote}\n\n` +
        `Receipt sent to the customer: ${order.receipt && order.receipt.sentAt ? 'yes' : `NO (${(order.receipt && order.receipt.error) || 'unknown'}). Resend it from ${site}/admin#orders`}\n\n` +
        `PayPal capture ID: ${order.paypal.captureId}`,
      attachments,
    });
  }

  // Each email is tried on its own, so one failing never stops the other.
  async function notify(order, req) {
    const site = siteOf(req);
    try {
      await sendReceipt(order, site);
      order = orders.update(order.id, { receipt: { sentAt: new Date().toISOString() } });
    } catch (e) {
      console.error(`[checkout] receipt email for order #${order.number} failed`, e.message);
      order = orders.update(order.id, { receipt: { error: e.message } });
    }
    await sendShopEmail(order, site).catch((e) => console.error(`[checkout] order email for #${order.number} failed`, e.message));
  }

  // ---- Editor: settings and orders ------------------------------------------

  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '50kb' }));
  api.get('/settings', (req, res) => res.json({ ok: true, settings: settings.forEditor(), states: US_STATES }));
  api.put('/settings', (req, res) => {
    const errors = settings.update(req.body || {}, clean);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    res.json({ ok: true, settings: settings.forEditor() });
  });
  api.post('/settings/test/paypal', async (req, res) => {
    if (!settings.paypalReady()) return res.json({ ok: false, message: 'Save the PayPal client ID and secret first.' });
    try {
      await paypal.accessToken(true);
      res.json({ ok: true, message: `Connected to PayPal (${settings.get().paypal.mode === 'live' ? 'live' : 'sandbox, test money only'}).` });
    } catch (e) {
      res.json({ ok: false, message: `PayPal said: ${e.message}` });
    }
  });
  api.post('/settings/test/shippo', async (req, res) => {
    if (!settings.shippoReady()) return res.json({ ok: false, message: 'Save the Shippo key and your ship-from address first.' });
    try {
      const f = settings.get().shipFrom;
      const r = await shippo.rates({ name: 'Test', street1: f.street1, city: f.city, state: f.state, zip: f.zip }, { length: 10, width: 8, height: 4, weight: 16 });
      res.json({
        ok: r.length > 0,
        message: r.length ? `Connected to Shippo${settings.get().shippo.key.startsWith('shippo_test_') ? ' (test mode)' : ''}. Sample 1 lb rate: ${r[0].label} ${money(r[0].cents)}.` : 'Connected, but no rates came back. Check your ship-from address.',
      });
    } catch (e) {
      res.json({ ok: false, message: `Shippo said: ${e.message}` });
    }
  });
  api.get('/orders/:id/receipt.pdf', async (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return res.status(404).json({ ok: false, message: 'That order no longer exists.' });
    res.type('pdf').set('Content-Disposition', `inline; filename="${pdfName(order)}"`).send(await pdfFor(order, siteOf(req)));
  });
  api.post('/orders/:id/receipt', async (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return res.status(404).json({ ok: false, message: 'That order no longer exists.' });
    try {
      await sendReceipt(order, siteOf(req));
      res.json({ ok: true, order: orders.update(order.id, { receipt: { sentAt: new Date().toISOString() } }), message: `Receipt sent to ${order.buyer.email}.` });
    } catch (e) {
      res.status(502).json({ ok: false, message: `Couldn't send it: ${e.message}` });
    }
  });
  api.get('/orders', (req, res) => res.json({ ok: true, orders: orders.all(), statuses: ORDER_STATUSES }));
  api.put('/orders/:id', (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return res.status(404).json({ ok: false, message: 'That order no longer exists.' });
    const status = (req.body || {}).status;
    if (!['shipped', 'refunded', 'paid', 'label'].includes(status) || (status === 'label' && !(order.label && order.label.url))) {
      return res.status(400).json({ ok: false, message: 'Choose a valid status.' });
    }
    res.json({ ok: true, order: orders.update(order.id, { status }) });
  });
  api.post('/orders/:id/label', async (req, res) => {
    const order = orders.get(req.params.id);
    if (!order) return res.status(404).json({ ok: false, message: 'That order no longer exists.' });
    if (order.label && order.label.url) return res.status(409).json({ ok: false, message: 'This order already has a label.' });
    if (!settings.shippoReady()) return res.status(400).json({ ok: false, message: 'Set up Shippo in Settings first.' });
    const updated = await purchaseLabel(order);
    if (updated.status === 'label') notify(updated, req).catch(() => {});
    res.status(updated.status === 'label' ? 200 : 502).json({ ok: updated.status === 'label', order: updated, message: updated.status === 'label' ? 'Label bought and emailed to you.' : `Shippo said: ${updated.label.error}` });
  });
  app.use('/api/admin', api);

  // What customers see of their own orders on the account page.
  const CUSTOMER_STATUS = {
    paid: 'Preparing to ship',
    label: 'Preparing to ship',
    'label-failed': 'Preparing to ship',
    pending: 'Payment pending',
    shipped: 'Shipped',
    refunded: 'Refunded',
  };
  function publicOrder(o) {
    return {
      number: o.number,
      createdAt: o.createdAt,
      status: CUSTOMER_STATUS[o.status] || 'Received',
      shipped: o.status === 'shipped',
      items: o.items.map((i) => ({ name: i.name, qty: i.qty, priceCents: i.priceCents, url: `/shop/${encodeURIComponent(i.slug || '')}` })),
      subtotalCents: o.subtotalCents,
      shipping: { label: o.shipping.label, cents: o.shipping.cents },
      taxCents: o.taxCents,
      totalCents: o.totalCents,
      to: o.to,
      tracking: o.label && o.label.tracking ? { number: o.label.tracking, url: o.label.trackingUrl || '' } : null,
    };
  }
  accounts.mount(app, {
    orders,
    clientIp,
    sameOrigin: auth.sameOrigin,
    mail,
    publicOrder,
    receipt: async (order, req) => ({ name: pdfName(order), pdf: await pdfFor(order, siteOf(req)) }),
  });

  // Cart and account pages: the page is the same for everyone; the browser
  // fills it in (the cart lives in the browser until checkout).
  const PAGE_CACHE = 'public, max-age=0, s-maxage=3600, must-revalidate';
  app.get('/cart', (req, res) => {
    res.set('Cache-Control', PAGE_CACHE).type('html').send(
      shell({
        title: 'Cart | Gils Customs',
        description: 'Your Gils Customs cart.',
        noindex: true,
        body: `
    <div class="container cart-page" id="cart-page">
      <h1>Your cart</h1>
      <p class="muted" id="cart-loading">Loading your cart...</p>
      <div id="cart-root" hidden>
        <ul class="cart-lines" id="cart-lines"></ul>
        <p class="cart-subtotal" id="cart-subtotal"></p>
        <p class="form-status" id="cart-problem" role="status" aria-live="polite"></p>
      </div>
      <div class="cart-empty" id="cart-empty" hidden>
        <p>Your cart is empty.</p>
        <a class="btn btn-primary" href="/shop">Browse the shop</a>
      </div>
      <form class="form-card checkout" id="checkout" hidden novalidate>
        <h2>Shipping &amp; payment</h2>
        <p class="muted" id="c-signin-note">Have an account? <a href="/account?next=/cart">Sign in</a> to fill in your saved address and keep your orders in one place. Or just check out as a guest.</p>
        <div class="form-grid">
          <div class="field"><label for="c-name">Full name <span class="req">*</span></label><input id="c-name" name="name" required maxlength="100" autocomplete="name"></div>
          <div class="field"><label for="c-email">Email <span class="req">*</span></label><input id="c-email" name="email" type="email" required maxlength="200" autocomplete="email"></div>
          <div class="field full"><label for="c-street1">Street address <span class="req">*</span></label><input id="c-street1" name="street1" required maxlength="100" autocomplete="address-line1"></div>
          <div class="field full"><label for="c-street2">Apt, suite, etc.</label><input id="c-street2" name="street2" maxlength="100" autocomplete="address-line2"></div>
          <div class="field"><label for="c-city">City <span class="req">*</span></label><input id="c-city" name="city" required maxlength="60" autocomplete="address-level2"></div>
          <div class="field"><label for="c-state">State <span class="req">*</span></label><select id="c-state" name="state" required autocomplete="address-level1"><option value="">Choose</option></select></div>
          <div class="field"><label for="c-zip">ZIP code <span class="req">*</span></label><input id="c-zip" name="zip" required inputmode="numeric" maxlength="10" pattern="\\d{5}(-\\d{4})?" autocomplete="postal-code"></div>
          <div class="field"><label for="c-phone">Phone</label><input id="c-phone" name="phone" type="tel" maxlength="40" autocomplete="tel"></div>
        </div>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit" id="c-quote">Get shipping &amp; tax</button>
          <p class="form-status" id="c-status" role="status" aria-live="polite"></p>
        </div>
        <div id="c-options" hidden>
          <fieldset class="ship-options"><legend>Shipping</legend><div id="c-rates"></div></fieldset>
          <table class="order-summary"><tbody id="c-summary"></tbody></table>
          <div id="c-paypal"></div>
          <p class="fineprint">Pay with PayPal, Venmo, Pay Later or a card. Payments are processed by PayPal; your card details never touch this site.</p>
        </div>
      </form>
      <div class="form-card" id="c-done" hidden></div>
      <p class="muted cart-offline" id="cart-offline" hidden>Online checkout isn't available right now. Use <strong>Request to buy</strong> on each item's page, or <a href="/contact-us">send me a message</a>.</p>
    </div>`,
      })
    );
  });

  app.get('/account', (req, res) => {
    res.set('Cache-Control', PAGE_CACHE).type('html').send(
      shell({
        title: 'Your account | Gils Customs',
        description: 'Sign in to see your Gils Customs orders and tracking.',
        noindex: true,
        body: `
    <div class="container account-page">
      <p class="muted" id="acct-loading">Loading...</p>
      <section id="acct-signin" hidden>
        <h1>Your account</h1>
        <p class="lead">See your orders, order numbers and tracking. No password: I'll email you a 6-digit code.</p>
        <form class="form-card acct-form" id="acct-email-form" novalidate>
          <div class="field"><label for="acct-email">Email</label><input id="acct-email" name="email" type="email" required maxlength="200" autocomplete="email"></div>
          <div class="form-actions"><button class="btn btn-primary" type="submit">Email me a code</button><p class="form-status" role="status" aria-live="polite"></p></div>
          <p class="fineprint">Use the email you ordered with and your past orders show up automatically.</p>
        </form>
        <form class="form-card acct-form" id="acct-code-form" hidden novalidate>
          <p id="acct-code-note"></p>
          <div class="field"><label for="acct-code">6-digit code</label><input id="acct-code" name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="7" pattern="\\d{6}"></div>
          <div class="form-actions"><button class="btn btn-primary" type="submit">Sign in</button><button class="link-btn" type="button" id="acct-restart">Use a different email</button><p class="form-status" role="status" aria-live="polite"></p></div>
        </form>
      </section>
      <section id="acct-home" hidden>
        <div class="acct-head">
          <div><h1>Your account</h1><p class="muted" id="acct-who"></p></div>
          <button class="btn btn-ghost btn-sm" type="button" id="acct-logout">Sign out</button>
        </div>
        <h2>Orders</h2>
        <div id="acct-orders" class="acct-orders"></div>
        <p class="muted" id="acct-no-orders" hidden>No orders yet. <a href="/shop">Browse the shop</a>.</p>
        <h2>Saved details</h2>
        <form class="form-card" id="acct-profile" novalidate>
          <p class="muted">Filled in for you at checkout. Updated automatically when you order.</p>
          <div class="form-grid">
            <div class="field"><label for="p-name">Full name</label><input id="p-name" name="name" maxlength="100" autocomplete="name"></div>
            <div class="field"><label for="p-phone">Phone</label><input id="p-phone" name="phone" type="tel" maxlength="40" autocomplete="tel"></div>
            <div class="field full"><label for="p-street1">Street address</label><input id="p-street1" name="street1" maxlength="100" autocomplete="address-line1"></div>
            <div class="field full"><label for="p-street2">Apt, suite, etc.</label><input id="p-street2" name="street2" maxlength="100" autocomplete="address-line2"></div>
            <div class="field"><label for="p-city">City</label><input id="p-city" name="city" maxlength="60" autocomplete="address-level2"></div>
            <div class="field"><label for="p-state">State</label><select id="p-state" name="state" autocomplete="address-level1"><option value="">Choose</option></select></div>
            <div class="field"><label for="p-zip">ZIP code</label><input id="p-zip" name="zip" inputmode="numeric" maxlength="10" autocomplete="postal-code"></div>
          </div>
          <div class="form-actions"><button class="btn btn-primary" type="submit">Save</button><p class="form-status" role="status" aria-live="polite"></p></div>
        </form>
      </section>
    </div>`,
      })
    );
  });

  // The Add to cart box on a product page.
  function checkoutSection(p) {
    if (!ready() || !shop.canCheckout(p)) return null;
    const first = shop.units(p).find((u) => shop.unitCanBuy(p, u)) || shop.units(p)[0];
    const qty = shop.unitMaxQty(first);
    const test = sandbox();
    const html = `${test ? '<p class="test-mode" data-test-mode hidden>Test mode (PayPal sandbox): only you can see Add to cart while logged in to the editor.</p>' : ''}
          <form class="add-to-cart" id="add-to-cart" data-product="${esc(p.id)}" data-max="${qty}"${test ? ' data-test-mode hidden' : ''}>
            <label class="qty-field"><span>Qty</span><input name="quantity" type="number" min="1" max="${qty}" value="1" inputmode="numeric"></label>
            <button class="btn btn-ghost" type="submit" name="go" value="add">Add to cart</button>
            <button class="btn btn-primary" type="submit" name="go" value="buy">Buy now</button>
            <p class="form-status" role="status" aria-live="polite"></p>
            <p class="v-offline" hidden>This option can't be bought online yet. <a href="/contact-us">Send me a message</a> to order it.</p>
          </form>
          <p class="fineprint"${test ? ' data-test-mode hidden' : ''}>Pay with PayPal, Venmo, Pay Later or a card at checkout.</p>`;
    return { html, live: !test };
  }

  return { checkoutSection, orders };
}

module.exports = { mountCheckout };
