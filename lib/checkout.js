'use strict';

// Online checkout on product pages: live shipping rates from Shippo, sales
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
  const { dataDir, auth, settings, shop, clean, clientIp, escapeHtml: esc, mail, EMAIL_RE } = deps;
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
  const json = (res, status, body) => res.status(status).json({ ok: status < 400, ...body });
  const shopApi = express.Router();
  shopApi.use(express.json({ limit: '20kb' }));

  shopApi.post('/quote', async (req, res) => {
    if (!ready()) return json(res, 503, { message: 'Online checkout is not available right now. Please send a request instead.' });
    if (tooManyQuotes(clientIp(req))) return json(res, 429, { message: 'Too many tries. Please wait a few minutes.' });
    const b = req.body || {};
    const p = shop.store.get(String(b.product || ''));
    if (!p || !shop.canCheckout(p)) return json(res, 409, { message: 'Sorry, this item is no longer available to buy online.' });
    const qty = Number(b.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > shop.maxQty(p)) return json(res, 400, { message: `Choose a quantity from 1 to ${shop.maxQty(p)}.` });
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

    let options;
    try {
      options = await shippo.rates(to, {
        length: p.box.length,
        width: p.box.width,
        height: Math.round(p.box.height * qty * 10) / 10,
        weight: Math.round(p.weightOz * qty * 10) / 10,
      });
    } catch (e) {
      console.error('[checkout] shipping rates failed', e.message);
      return json(res, 502, { message: "Couldn't get shipping rates for that address. Please check it, or send a request instead." });
    }
    if (!options.length) return json(res, 422, { message: 'No shipping options were found for that address. Please check it, or send a request instead.' });

    const subtotal = p.priceCents * qty;
    const tax = settings.taxFor(to.state);
    const priced = options.slice(0, 4).map((o, i) => {
      const taxCents = Math.round(((subtotal + (tax.shipping ? o.cents : 0)) * tax.rate) / 100);
      return { ...o, id: String(i), taxCents, totalCents: subtotal + o.cents + taxCents };
    });
    const quote = {
      id: crypto.randomBytes(12).toString('hex'),
      createdAt: Date.now(),
      product: { id: p.id, name: p.name, priceCents: p.priceCents },
      qty,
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
    const p = shop.store.get(q.product.id);
    if (!p || !shop.canCheckout(p) || q.qty > shop.maxQty(p)) return json(res, 409, { message: 'Sorry, this item just sold out.' });
    try {
      const order = await paypal.call('POST', '/v2/checkout/orders', {
        intent: 'CAPTURE',
        purchase_units: [
          {
            custom_id: q.id,
            description: `${q.product.name} x${q.qty}`.slice(0, 127),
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
    if (existing) return json(res, 200, { number: existing.number });
    const q = [...quotes.values()].find((x) => x.paypalOrderId === paypalOrderId);
    if (!q) return json(res, 410, { message: 'Your checkout expired before payment. You have not been charged.' });
    if (q.capturing) return json(res, 409, { message: 'Your payment is already being processed.' });
    const o = q.options.find((x) => x.id === q.option);
    const p = shop.store.get(q.product.id);
    if (!p || !shop.canCheckout(p) || q.qty > shop.maxQty(p)) {
      return json(res, 409, { message: 'Sorry, this item sold out before payment went through. You have not been charged.' });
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

    if (p.stock !== null) shop.store.update(p.id, { stock: Math.max(0, p.stock - q.qty) });
    const order = orders.create({
      status: cap.status === 'PENDING' ? 'pending' : 'paid',
      product: q.product,
      qty: q.qty,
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
    console.log(`[checkout] order #${order.number} paid: ${q.product.name} x${q.qty}, ${money(o.totalCents)}`);
    json(res, 200, { number: order.number });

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
        const p = shop.store.get(order.product.id) || {};
        const fresh = await shippo.rates(order.to, {
          length: p.box.length,
          width: p.box.width,
          height: Math.round(p.box.height * order.qty * 10) / 10,
          weight: Math.round(p.weightOz * order.qty * 10) / 10,
        });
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

  async function notify(order, req) {
    if (!mail.transporter) return;
    const site = `${req.protocol}://${req.get('host')}`;
    const lines = [
      `${order.product.name} x${order.qty}: ${money(order.subtotalCents)}`,
      `Shipping (${order.shipping.label}): ${money(order.shipping.cents)}`,
      `Sales tax${order.taxRate ? ` (${order.taxRate}%)` : ''}: ${money(order.taxCents)}`,
      `Total paid: ${money(order.totalCents)}`,
    ];
    const attachments = [];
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
      subject: `New order #${order.number}: ${order.product.name} x${order.qty} (${money(order.totalCents)})`,
      text:
        `${lines.join('\n')}\n\nShip to:\n${addressLines(order.to).join('\n')}\n` +
        `Email: ${order.buyer.email}${order.buyer.phone ? `\nPhone: ${order.buyer.phone}` : ''}\n\n${labelNote}\n\n` +
        `PayPal capture ID: ${order.paypal.captureId}`,
      attachments,
    });
    await mail.transporter
      .sendMail({
        from: { name: 'Gils Customs', address: mail.MAIL_FROM },
        to: order.buyer.email,
        replyTo: mail.MAIL_TO,
        subject: `Your Gils Customs order #${order.number}`,
        text:
          `Hi ${order.buyer.name},\n\nThanks for your order! Here's your receipt.\n\n${lines.join('\n')}\n\n` +
          `Shipping to:\n${addressLines(order.to).join('\n')}\n\n` +
          (order.label && order.label.trackingUrl
            ? `Tracking: ${order.label.trackingUrl}\n(It will start updating once the package is dropped off.)\n\n`
            : "I'll let you know when it ships.\n\n") +
          `Questions? Just reply to this email.\n\n- David, Gils Customs`,
      })
      .catch((e) => console.error('[checkout] receipt email failed', e.message));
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

  // What the product page needs to show the checkout.
  function checkoutSection(p) {
    if (!ready() || !shop.canCheckout(p)) return '';
    const qty = shop.maxQty(p);
    const states = Object.entries(US_STATES)
      .map(([code, name]) => `<option value="${code}">${esc(name)}</option>`)
      .join('');
    return `<form class="form-card checkout" id="checkout" data-product="${esc(p.id)}" data-client-id="${esc(settings.get().paypal.clientId)}" novalidate>
            <h2>Buy now</h2>
            <p class="muted">Pay with PayPal or Venmo (Pay Later and cards work too). Shipping and sales tax are worked out from your address.</p>
            <div class="form-grid">
              <div class="field"><label for="c-name">Full name <span class="req">*</span></label><input id="c-name" name="name" required maxlength="100" autocomplete="name"></div>
              <div class="field"><label for="c-email">Email <span class="req">*</span></label><input id="c-email" name="email" type="email" required maxlength="200" autocomplete="email"></div>
              <div class="field full"><label for="c-street1">Street address <span class="req">*</span></label><input id="c-street1" name="street1" required maxlength="100" autocomplete="address-line1"></div>
              <div class="field full"><label for="c-street2">Apt, suite, etc.</label><input id="c-street2" name="street2" maxlength="100" autocomplete="address-line2"></div>
              <div class="field"><label for="c-city">City <span class="req">*</span></label><input id="c-city" name="city" required maxlength="60" autocomplete="address-level2"></div>
              <div class="field"><label for="c-state">State <span class="req">*</span></label><select id="c-state" name="state" required autocomplete="address-level1"><option value="">Choose</option>${states}</select></div>
              <div class="field"><label for="c-zip">ZIP code <span class="req">*</span></label><input id="c-zip" name="zip" required inputmode="numeric" maxlength="10" pattern="\\d{5}(-\\d{4})?" autocomplete="postal-code"></div>
              <div class="field"><label for="c-phone">Phone</label><input id="c-phone" name="phone" type="tel" maxlength="40" autocomplete="tel"></div>
              <div class="field"><label for="c-qty">Quantity</label><input id="c-qty" name="quantity" type="number" min="1" max="${qty}" value="1" inputmode="numeric"></div>
            </div>
            <div class="form-actions">
              <button class="btn btn-primary" type="submit" id="c-quote">Get shipping &amp; tax</button>
              <p class="form-status" id="c-status" role="status" aria-live="polite"></p>
            </div>
            <div id="c-options" hidden>
              <fieldset class="ship-options"><legend>Shipping</legend><div id="c-rates"></div></fieldset>
              <table class="order-summary"><tbody id="c-summary"></tbody></table>
              <div id="c-paypal"></div>
              <p class="fineprint">Payments are processed by PayPal. Your card details never touch this site.</p>
            </div>
            <div id="c-done" hidden></div>
          </form>`;
  }

  return { checkoutSection, orders };
}

module.exports = { mountCheckout };
