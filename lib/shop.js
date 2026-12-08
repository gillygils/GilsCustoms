'use strict';

// The shop: products stored in DATA_DIR/shop/products.json with photos in
// DATA_DIR/shop/images, the public /shop pages, "Request to buy" emails, and
// the API the shop editor (/admin) uses. There's no online checkout: a
// request is emailed, and payment is arranged by PayPal or Venmo.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { savePhotos, removePhotos } = require('./photos');

const STATUSES = { active: 'Available', 'sold-out': 'Sold out', hidden: 'Hidden' };
const MAX_IMAGES = 12;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
// Photos are processed in memory, so each upload batch is capped.
const MAX_UPLOAD_FILES = 8;
const MAX_QTY = 10;
// Shop pages change when you edit products, so Cloudflare only keeps them a minute.
const SHOP_CACHE = 'public, max-age=0, s-maxage=60, must-revalidate';
const NO_STORE = 'no-store, private';

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

function createStore(dir) {
  const file = path.join(dir, 'products.json');
  const imageDir = path.join(dir, 'images');
  fs.mkdirSync(imageDir, { recursive: true });

  let products = [];
  try {
    products = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(products)) throw new Error('not a list');
  } catch (e) {
    if (e.code !== 'ENOENT') {
      // Keep the damaged file for recovery instead of overwriting it.
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`[shop] products.json could not be read (${e.message}); moved it to ${aside}`);
    }
    products = [];
  }

  function save() {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(products, null, 2));
    fs.renameSync(tmp, file);
  }

  function uniqueSlug(name, exceptId) {
    const base =
      name
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'product';
    let slug = base;
    for (let n = 2; products.some((p) => p.slug === slug && p.id !== exceptId); n++) slug = `${base}-${n}`;
    return slug;
  }

  const removeImageFiles = (images) => removePhotos(images, imageDir);

  return {
    imageDir,
    all: () => products,
    get: (id) => products.find((p) => p.id === id),
    bySlug: (slug) => products.find((p) => p.slug === slug),
    create(data) {
      const now = new Date().toISOString();
      const product = {
        id: `p_${crypto.randomBytes(5).toString('hex')}`,
        slug: uniqueSlug(data.name),
        ...data,
        images: [],
        createdAt: now,
        updatedAt: now,
      };
      products.unshift(product);
      save();
      return product;
    },
    update(id, data) {
      const product = products.find((p) => p.id === id);
      if (!product) return null;
      if (data.images) {
        // The editor sends the photos it wants to keep, in order.
        const keep = data.images.map((f) => product.images.find((img) => img.file === f)).filter(Boolean);
        removeImageFiles(product.images.filter((img) => !keep.includes(img)));
        data.images = keep;
      }
      Object.assign(product, data, { updatedAt: new Date().toISOString() });
      save();
      return product;
    },
    addImages(id, images) {
      const product = products.find((p) => p.id === id);
      product.images.push(...images);
      product.updatedAt = new Date().toISOString();
      save();
      return product;
    },
    remove(id) {
      const i = products.findIndex((p) => p.id === id);
      if (i < 0) return false;
      removeImageFiles(products[i].images);
      products.splice(i, 1);
      save();
      return true;
    },
    reorder(ids) {
      const rank = new Map(ids.map((id, i) => [id, i]));
      products.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
      save();
    },
  };
}

// Checks what the editor sent. Prices are kept as whole cents.
function parseProduct(body, clean) {
  const errors = [];
  const data = {};
  data.name = clean(body.name, 120);
  if (!data.name) errors.push('Give the product a name.');
  const PRICE = /^\d{1,6}(\.\d{1,2})?$/;
  const cents = (v) => Math.round(Number(String(v ?? '').replace(/[$,\s]/g, '')) * 100);
  const priceOk = (v) => PRICE.test(String(v ?? '').replace(/[$,\s]/g, ''));
  data.category = clean(body.category, 40);
  data.description = clean(body.description, 5000);
  data.status = Object.hasOwn(STATUSES, body.status) ? body.status : 'hidden';
  if (body.stock === '' || body.stock === null || body.stock === undefined) data.stock = null;
  else if (/^\d{1,4}$/.test(String(body.stock))) data.stock = Number(body.stock);
  else errors.push('Stock should be a whole number, or leave it empty.');
  // Shipping: weight (oz) and box size (in), needed for live rates at checkout.
  const num = (v) => (v === '' || v === null || v === undefined ? null : Number(v));
  const weight = num(body.weightOz);
  const box = { length: num(body.boxLength), width: num(body.boxWidth), height: num(body.boxHeight) };
  if (weight !== null && !(weight > 0 && weight <= 2400)) errors.push('Weight should be in ounces, more than 0 (16 oz = 1 lb).');
  else data.weightOz = weight;
  if (Object.values(box).some((v) => v !== null && !(v > 0 && v <= 108))) errors.push('Box sizes should be in inches, from 0 to 108.');
  else data.box = Object.values(box).every((v) => v !== null) ? box : null;
  if (Array.isArray(body.images)) data.images = body.images.filter((f) => typeof f === 'string');

  // Options (e.g. Board only / Board + controller), each with its own price,
  // stock and, if different, its own weight and box size.
  data.variants = [];
  for (const v of Array.isArray(body.variants) ? body.variants.slice(0, 12) : []) {
    const vName = clean(v && v.name, 80);
    if (!vName && !(v && v.price)) continue;
    if (!vName) errors.push('Give every option a name.');
    if (!priceOk(v.price)) errors.push(`Enter a price for "${vName || 'an option'}" like 49 or 49.99.`);
    let vStock = null;
    if (!(v.stock === '' || v.stock === null || v.stock === undefined)) {
      if (/^\d{1,4}$/.test(String(v.stock))) vStock = Number(v.stock);
      else errors.push(`Stock for "${vName}" should be a whole number, or leave it empty.`);
    }
    const vw = num(v.weightOz);
    const vb = { length: num(v.boxLength), width: num(v.boxWidth), height: num(v.boxHeight) };
    if (vw !== null && !(vw > 0 && vw <= 2400)) errors.push(`Weight for "${vName}" should be in ounces, more than 0.`);
    if (Object.values(vb).some((x) => x !== null && !(x > 0 && x <= 108))) errors.push(`Box size for "${vName}" should be in inches, from 0 to 108.`);
    const id = typeof v.id === 'string' && /^v_[a-f0-9]{8}$/.test(v.id) ? v.id : `v_${crypto.randomBytes(4).toString('hex')}`;
    data.variants.push({
      id,
      name: vName,
      priceCents: priceOk(v.price) ? cents(v.price) : 0,
      stock: vStock,
      weightOz: vw,
      box: Object.values(vb).every((x) => x !== null) ? vb : null,
    });
  }
  if (data.variants.length) {
    // The product's own price/stock follow its options.
    data.priceCents = Math.min(...data.variants.map((v) => v.priceCents));
    data.stock = null;
  } else if (!priceOk(body.price)) {
    errors.push('Enter a price like 49 or 49.99.');
  } else {
    data.priceCents = cents(body.price);
  }
  return { errors, data };
}

const money = (cents) =>
  '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
const isVisible = (p) => p.status !== 'hidden';
// What can be bought: each option, or the product itself if it has none.
// An option without its own weight / box size uses the product's.
const units = (p) =>
  p.variants && p.variants.length
    ? p.variants.map((v) => ({ ...v, weightOz: v.weightOz ?? p.weightOz, box: v.box ?? p.box }))
    : [{ id: '', name: '', priceCents: p.priceCents, stock: p.stock, weightOz: p.weightOz, box: p.box }];
const unitOf = (p, variant) => units(p).find((u) => u.id === String(variant || '')) || null;
const unitCanBuy = (p, u) => p.status === 'active' && u.stock !== 0;
const unitMaxQty = (u) => Math.min(MAX_QTY, u.stock ?? MAX_QTY);
// Online checkout also needs the weight and box size for shipping rates.
const unitCanCheckout = (p, u) => unitCanBuy(p, u) && u.weightOz > 0 && Boolean(u.box);
const unitName = (p, u) => (u.name ? `${p.name} (${u.name})` : p.name);
const canBuy = (p) => units(p).some((u) => unitCanBuy(p, u));
const maxQty = (p) => Math.max(...units(p).map(unitMaxQty));
const canCheckout = (p) => units(p).some((u) => unitCanCheckout(p, u));
const priceLabel = (p) => {
  const prices = units(p).map((u) => u.priceCents);
  const low = Math.min(...prices);
  return prices.some((c) => c !== low) ? `From ${money(low)}` : money(low);
};

// ---------------------------------------------------------------------------
// Public pages
// ---------------------------------------------------------------------------

function mountShop(app, deps) {
  const { dataDir, auth, shell, escapeHtml: esc, clean, clientIp, rateLimited, turnstileProblem, mail, EMAIL_RE } = deps;
  const store = createStore(path.join(dataDir, 'shop'));
  // Filled in by the checkout module (lib/checkout.js) once it's mounted.
  // Returns null, or { html, live } (live: false while PayPal is in sandbox).
  let checkoutSection = () => null;
  // Filled in by the reviews module (lib/reviews.js).
  let reviews = { productSection: () => '', productBadge: () => '', productSummary: () => ({ count: 0, avg: 0 }) };
  const requestsFile = path.join(dataDir, 'shop', 'requests.jsonl');

  const imageUrl = (f) => `/media/shop/${encodeURIComponent(f)}`;
  const paragraphs = (text) =>
    text
      .split(/\n{2,}/)
      .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');

  function card(p) {
    const cover = p.images[0];
    const badge = canBuy(p) ? '' : '<span class="product-badge">Sold out</span>';
    return `<a class="product-card" href="/shop/${esc(p.slug)}" data-category="${esc(p.category)}">
          <div class="product-thumb">${
            cover
              ? `<img src="${imageUrl(cover.thumb)}" alt="${esc(p.name)}" loading="lazy" width="640" height="${Math.round((640 * cover.h) / cover.w) || 640}">`
              : '<span class="product-noimg">Photo coming soon</span>'
          }${badge}</div>
          <div class="product-info">
            ${p.category ? `<span class="product-cat">${esc(p.category)}</span>` : ''}
            <h2>${esc(p.name)}</h2>
            <p class="product-price">${priceLabel(p)}</p>
            ${reviews.productBadge(p.id)}
          </div>
        </a>`;
  }

  const HOW_TO_BUY = `<ol class="buy-steps">
              <li><strong>Send a request</strong> with the form below.</li>
              <li><strong>I confirm</strong> availability and shipping, and send a PayPal or Venmo request.</li>
              <li><strong>It ships</strong> once payment is in, carefully packed.</li>
            </ol>`;

  app.get('/shop', (req, res) => {
    const list = store.all().filter(isVisible);
    const categories = [...new Set(list.map((p) => p.category).filter(Boolean))];
    const filters =
      categories.length > 1
        ? `<div class="shop-filters" role="group" aria-label="Filter by category">
          <button type="button" class="chip is-on" data-filter="">All</button>
          ${categories.map((c) => `<button type="button" class="chip" data-filter="${esc(c)}">${esc(c)}</button>`).join('\n          ')}
        </div>`
        : '';
    const body = `
    <div class="container page-title" style="text-align:left;padding-bottom:0">
      <span class="eyebrow">Shop</span>
      <h1>Parts, kits &amp; lights</h1>
      <p class="lead" style="margin-inline:0">Ready-made pieces from my bench. ${
        store.all().some((p) => (checkoutSection(p) || {}).live)
          ? 'Add what you like to your cart and check out with PayPal or Venmo, or send a request if you have questions first.'
          : "Send a request on any item and I'll confirm it and send a PayPal or Venmo request."
      } Looking for a custom build? <a href="/pricing">See services &amp; pricing</a>.</p>
    </div>
    <section style="padding-top:2rem">
      <div class="container">
        ${filters}
        ${
          list.length
            ? `<div class="product-grid">\n        ${list.map(card).join('\n        ')}\n        </div>`
            : `<div class="shop-empty"><h2>New items coming soon</h2><p>Nothing is listed right now. Follow <a href="https://www.instagram.com/gilscustoms/" target="_blank" rel="noopener">@gilscustoms</a> to see new parts and kits first, or <a href="/contact-us">send me a message</a>.</p></div>`
        }
        <p class="fineprint">Shipping is calculated separately and confirmed before you pay. Questions? See the <a href="/faq#shipping">shipping FAQ</a>.</p>
      </div>
    </section>`;
    res.set('Cache-Control', SHOP_CACHE).type('html').send(
      shell({
        title: 'Shop | Gils Customs',
        description: 'Custom lighting parts, kits and ready-made lights from Gils Customs.',
        body,
        current: '/shop',
        path: '/shop',
        breadcrumbs: [
          ['Home', '/'],
          ['Shop', '/shop'],
        ],
      })
    );
  });

  app.get('/shop/:slug', (req, res, next) => {
    const p = store.bySlug(req.params.slug);
    if (!p || !isVisible(p)) return next();
    const gallery = p.images.length
      ? `<div class="gallery-main"><img id="gallery-main" src="${imageUrl(p.images[0].file)}" alt="${esc(p.name)}" width="${p.images[0].w}" height="${p.images[0].h}" fetchpriority="high"></div>
          ${
            p.images.length > 1
              ? `<div class="gallery-thumbs">${p.images
                  .map(
                    (img, i) =>
                      `<a href="${imageUrl(img.file)}" data-full="${imageUrl(img.file)}" data-w="${img.w}" data-h="${img.h}"${i === 0 ? ' aria-current="true"' : ''}><img src="${imageUrl(img.thumb)}" alt="${esc(p.name)} photo ${i + 1}" loading="lazy" width="120" height="120"></a>`
                  )
                  .join('')}</div>`
              : ''
          }`
      : '<div class="gallery-main"><span class="product-noimg">Photo coming soon</span></div>';
    const all = units(p);
    const hasOptions = Boolean(p.variants && p.variants.length);
    const first = all.find((u) => unitCanBuy(p, u)) || all[0];
    const qty = unitMaxQty(first);
    const picker = hasOptions
      ? `<fieldset class="variant-picker" id="variant-picker">
            <legend>Choose an option</legend>
            ${all
              .map((u) => {
                const ok = unitCanBuy(p, u);
                return `<label class="variant${ok ? '' : ' is-out'}"><input type="radio" name="variant" value="${esc(u.id)}" data-price="${esc(money(u.priceCents))}" data-max="${unitMaxQty(u)}" data-stock="${u.stock ?? ''}" data-online="${unitCanCheckout(p, u) ? 1 : 0}"${u === first ? ' checked' : ''}${ok ? '' : ' disabled'}><span class="v-name">${esc(u.name)}</span><span class="v-price">${ok ? esc(money(u.priceCents)) : 'Sold out'}</span></label>`;
              })
              .join('')}
          </fieldset>`
      : '';
    const cart = checkoutSection(p);
    // Live checkout replaces the request form; in test mode both are there and
    // the cart only appears for you (see public/js/shop.js).
    const cartBox = cart && cart.live ? cart.html : '';
    const testBox = cart && !cart.live ? cart.html : '';
    const form = canBuy(p)
      ? `<form class="form-card buy-form" id="buy-form" action="/api/shop/request" method="post" enctype="multipart/form-data" data-contact-form>
            <h2>Request to buy</h2>
            ${HOW_TO_BUY}
            <input type="hidden" name="product" value="${esc(p.id)}">
            <input type="hidden" name="variant" id="buy-variant" value="${esc(first.id)}">
            ${hasOptions ? `<p class="buy-option">Option: <strong id="buy-option-name">${esc(first.name)}</strong></p>` : ''}
            <input type="hidden" name="started_at" value="">
            <div class="hp" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
            <div class="form-grid">
              <div class="field">
                <label for="b-name">Name <span class="req">*</span></label>
                <input id="b-name" name="name" type="text" required maxlength="100" autocomplete="name">
              </div>
              <div class="field">
                <label for="b-email">Email <span class="req">*</span></label>
                <input id="b-email" name="email" type="email" required maxlength="200" autocomplete="email">
              </div>
              <div class="field">
                <label for="b-phone">Phone</label>
                <input id="b-phone" name="phone" type="tel" maxlength="40" autocomplete="tel">
              </div>
              <div class="field">
                <label for="b-qty">Quantity</label>
                <input id="b-qty" name="quantity" type="number" min="1" max="${qty}" value="1" required inputmode="numeric">
              </div>
              <div class="field full">
                <label for="b-message">Anything I should know?</label>
                <textarea id="b-message" name="message" maxlength="2000" placeholder="Your vehicle, shipping ZIP code, questions..."></textarea>
              </div>
            </div>
            <div class="cf-turnstile" data-sitekey="__TURNSTILE_SITE_KEY__"></div>
            <div class="form-actions">
              <button class="btn btn-primary" type="submit">Send request</button>
              <p class="form-status" role="status" aria-live="polite"></p>
            </div>
          </form>`
      : `<div class="form-card sold-out-note"><h2>Sold out</h2><p>This one's gone for now. <a href="/contact-us">Send me a message</a> to ask about a restock or something similar.</p></div>`;
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: p.name,
      description: p.description.slice(0, 500),
      image: p.images.map((img) => imageUrl(img.file)),
      offers: {
        '@type': 'Offer',
        price: (first.priceCents / 100).toFixed(2),
        priceCurrency: 'USD',
        availability: canBuy(p) ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut',
      },
    };
    const rating = reviews.productSummary(p.id);
    if (rating.count) ld.aggregateRating = { '@type': 'AggregateRating', ratingValue: rating.avg.toFixed(1), reviewCount: rating.count };
    const body = `
    <div class="container product-page">
      <a class="back-link" href="/shop">&larr; Back to shop</a>
      <div class="product-layout">
        <div class="product-gallery">
          ${gallery}
        </div>
        <div class="product-details">
          ${p.category ? `<span class="eyebrow">${esc(p.category)}</span>` : ''}
          <h1>${esc(p.name)}</h1>
          ${rating.count ? `<a class="title-rating" href="#reviews">${reviews.productBadge(p.id)}</a>` : ''}
          <p class="product-price big"><span id="unit-price">${money(first.priceCents)}</span> ${canBuy(p) ? '' : '<span class="product-badge inline">Sold out</span>'}</p>
          <p class="stock-note" id="stock-note"${first.stock && canBuy(p) && first.stock <= 3 ? '' : ' hidden'}>Only ${first.stock || 0} left</p>
          <div class="product-desc">${paragraphs(p.description)}</div>
          ${canBuy(p) ? picker : ''}
          ${
            cartBox
              ? `${cartBox}
          <p class="ask-link">Questions about this item? <a href="/contact-us">Send me a message</a>.</p>`
              : `${testBox}<p class="fineprint">Plus shipping, confirmed before you pay.</p>`
          }
        </div>
      </div>
      ${cartBox ? '' : `<div class="buy-wrap">
          ${form}
      </div>`}
      ${reviews.productSection(p)}
    </div>
    <script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
    res.set('Cache-Control', SHOP_CACHE).type('html').send(
      shell({
        title: `${esc(p.name)} | Gils Customs Shop`,
        description: esc(p.description.slice(0, 155) || `${p.name} from Gils Customs.`),
        body,
        current: '/shop',
        path: `/shop/${encodeURIComponent(p.slug)}`,
        image: p.images[0] ? imageUrl(p.images[0].file) : undefined,
        type: 'product',
        breadcrumbs: [
          ['Home', '/'],
          ['Shop', '/shop'],
          [p.name, `/shop/${encodeURIComponent(p.slug)}`],
        ],
      })
    );
  });

  // Product photos have random names, so they can be cached for a year.
  app.use(
    '/media/shop',
    express.static(store.imageDir, {
      index: false,
      setHeaders: (res) => res.set('Cache-Control', 'public, max-age=31536000, immutable'),
    })
  );

  // ---------------------------------------------------------------------------
  // Request to buy
  // ---------------------------------------------------------------------------

  const formOnly = multer({ limits: { fields: 20, fieldSize: 10000, files: 0 } }).none();

  app.post('/api/shop/request', formOnly, async (req, res) => {
    const json = (status, message) => res.status(status).json({ ok: status < 400, message });
    const body = req.body || {};
    if (body.website) return json(200, 'Thanks!');
    const startedAt = Number(body.started_at);
    if (startedAt && Date.now() - startedAt < deps.MIN_FILL_TIME_MS) return json(200, 'Thanks!');
    const ip = clientIp(req);
    if (rateLimited(ip)) return json(429, 'Too many messages in a short time. Please try again in a few minutes.');

    const p = store.get(String(body.product || ''));
    if (!p || !isVisible(p)) return json(404, 'That item is no longer listed.');
    const unit = unitOf(p, body.variant) || (!(p.variants && p.variants.length) ? unitOf(p, '') : null);
    if (!unit) return json(400, 'Please choose an option.');
    if (!unitCanBuy(p, unit)) return json(409, 'Sorry, that just sold out.');
    const itemName = unitName(p, unit);
    const f = {
      name: clean(body.name, 100),
      email: clean(body.email, 200),
      phone: clean(body.phone, 40),
      message: clean(body.message, 2000),
    };
    const quantity = Number(body.quantity);
    if (!f.name) return json(400, 'Please enter your name.');
    if (!EMAIL_RE.test(f.email)) return json(400, 'Please enter a valid email address.');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > unitMaxQty(unit)) {
      return json(400, `Please choose a quantity from 1 to ${unitMaxQty(unit)}.`);
    }
    const problem = await turnstileProblem(body['cf-turnstile-response'], ip);
    if (problem) {
      console.log(`[shop] rejected a request that failed the spam check: ${problem} (${ip})`);
      return json(403, `The spam check didn't pass. Please refresh the page and try again, or email ${mail.MAIL_TO}.`);
    }

    const total = money(unit.priceCents * quantity);
    const record = {
      receivedAt: new Date().toISOString(),
      ip,
      product: { id: p.id, name: itemName, variant: unit.id, priceCents: unit.priceCents },
      quantity,
      ...f,
    };
    try {
      fs.appendFileSync(requestsFile, JSON.stringify(record) + '\n');
    } catch (e) {
      console.error('[shop] could not save request', e);
    }
    if (!mail.transporter) {
      console.log(`[shop] saved purchase request for ${itemName} from ${f.email} (email not configured)`);
      return json(200, "Thanks! I'll be in touch soon.");
    }

    const site = `${req.protocol}://${req.get('host')}`;
    const rows = [
      ['Item', `${itemName}, ${money(unit.priceCents)} each`],
      ['Quantity', String(quantity)],
      ['Total before shipping', total],
      ['Name', f.name],
      ['Email', f.email],
      ['Phone', f.phone],
      ['Item page', `${site}/shop/${p.slug}`],
    ].filter(([, v]) => v);
    try {
      await mail.transporter.sendMail({
        from: { name: 'Gils Customs Website', address: mail.MAIL_FROM },
        to: mail.MAIL_TO,
        replyTo: { name: f.name, address: f.email },
        subject: `Purchase request: ${itemName} x${quantity} (${f.name})`,
        text: rows.map(([k, v]) => `${k}: ${v}`).join('\n') + (f.message ? `\n\nMessage:\n${f.message}` : ''),
        html:
          `<table cellpadding="6" style="border-collapse:collapse;font-family:sans-serif">` +
          rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join('') +
          `</table>` +
          (f.message ? `<p style="font-family:sans-serif;white-space:pre-wrap">${esc(f.message)}</p>` : ''),
      });
      if (mail.SEND_AUTO_REPLY) {
        await mail.transporter
          .sendMail({
            from: { name: 'Gils Customs', address: mail.MAIL_FROM },
            to: f.email,
            replyTo: mail.MAIL_TO,
            subject: `Your request for ${itemName}`,
            text:
              `Hi ${f.name},\n\nThanks for your request for ${itemName} (x${quantity}, ${total} before shipping). ` +
              `I'll confirm availability and shipping, then send you a PayPal or Venmo request.\n\n- David, Gils Customs`,
          })
          .catch((e) => console.error('[shop] auto-reply failed', e.message));
      }
    } catch (e) {
      console.error('[shop] email failed; request is saved on disk', e.message);
      return json(502, `Your request couldn't be emailed right now. Please email ${mail.MAIL_TO} directly.`);
    }
    console.log(`[shop] emailed purchase request for ${itemName} from ${f.email}`);
    return json(200, "Thanks! I'll confirm and send a PayPal or Venmo request soon.");
  });

  // ---------------------------------------------------------------------------
  // Shop editor (/admin) and its API
  // ---------------------------------------------------------------------------

  const ADMIN_DIR = path.join(__dirname, '..', 'admin');
  const adminHeaders = (res) => res.set({ 'Cache-Control': NO_STORE, 'X-Robots-Tag': 'noindex, nofollow' });

  function loginPage(message = '', status = 200) {
    const setup = !auth.enabled;
    const body = `
    <section class="center-page">
      <div class="container" style="max-width:440px">
        <form class="form-card login-card" method="post" action="/admin/login">
          <span class="eyebrow">Shop editor</span>
          <h1 style="font-size:1.8rem">${setup ? 'Not set up yet' : 'Log in'}</h1>
          ${
            setup
              ? '<p class="muted">Set a password on the server first:<br><code>npm run set-admin-password</code><br>then restart the site.</p>'
              : `${message ? `<p class="form-status err" role="alert">${esc(message)}</p>` : ''}
          <div class="field">
            <label for="a-password">Password</label>
            <input id="a-password" name="password" type="password" required autocomplete="current-password" autofocus>
          </div>
          <input type="hidden" name="next" id="a-next" value="">
          <div class="form-actions"><button class="btn btn-primary" type="submit">Log in</button></div>
          <script>document.getElementById('a-next').value = location.hash;</script>`
          }
        </form>
      </div>
    </section>`;
    return {
      status,
      html: shell({ title: 'Shop editor | Gils Customs', description: '', body, current: '', noindex: true }),
    };
  }

  app.get('/admin', (req, res) => {
    adminHeaders(res);
    if (!auth.isAdmin(req)) {
      const page = loginPage();
      return res.status(page.status).type('html').send(page.html);
    }
    res.sendFile(path.join(ADMIN_DIR, 'index.html'));
  });

  app.post('/admin/login', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    adminHeaders(res);
    if (!auth.sameOrigin(req)) return res.status(403).type('text').send('Forbidden');
    const result = auth.tryLogin(req, (req.body || {}).password);
    if (!result.ok) {
      const page = loginPage(result.message, result.status);
      return res.status(page.status).type('html').send(page.html);
    }
    auth.setSession(req, res);
    // Back to the tab they were sent to (e.g. /admin#reviews from a review email).
    const next = ['#products', '#reviews', '#orders', '#quotes', '#builds', '#pages', '#settings'].includes((req.body || {}).next) ? req.body.next : '';
    res.redirect(303, `/admin${next}`);
  });

  app.post('/admin/logout', (req, res) => {
    adminHeaders(res);
    if (!auth.sameOrigin(req)) return res.status(403).type('text').send('Forbidden');
    auth.clearSession(req, res);
    res.redirect(303, '/admin');
  });

  // The editor's own script and styles are only served to you once logged in.
  app.get(['/admin/admin.js', '/admin/admin-reviews.js', '/admin/admin-shop.js', '/admin/admin-quotes.js', '/admin/admin-builds.js', '/admin/admin-pages.js', '/admin/admin.css'], (req, res, next) => {
    adminHeaders(res);
    if (!auth.isAdmin(req)) return next();
    res.sendFile(path.join(ADMIN_DIR, path.basename(req.path)));
  });

  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '100kb' }));

  const withUrls = (p) => ({
    ...p,
    images: p.images.map((img) => ({ ...img, url: imageUrl(img.file), thumbUrl: imageUrl(img.thumb) })),
  });

  api.get('/products', (req, res) => res.json({ ok: true, products: store.all().map(withUrls) }));

  api.post('/products', (req, res) => {
    const { errors, data } = parseProduct(req.body || {}, clean);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    delete data.images;
    const p = store.create(data);
    console.log(`[admin] created product ${p.id} "${p.name}"`);
    res.status(201).json({ ok: true, product: withUrls(p) });
  });

  api.put('/products/order', (req, res) => {
    const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.filter((id) => typeof id === 'string') : null;
    if (!ids) return res.status(400).json({ ok: false, message: 'Send the product ids in order.' });
    store.reorder(ids);
    res.json({ ok: true });
  });

  api.put('/products/:id', (req, res) => {
    if (!store.get(req.params.id)) return res.status(404).json({ ok: false, message: 'That product no longer exists.' });
    const { errors, data } = parseProduct(req.body || {}, clean);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    const p = store.update(req.params.id, data);
    res.json({ ok: true, product: withUrls(p) });
  });

  api.delete('/products/:id', (req, res) => {
    if (!store.remove(req.params.id)) return res.status(404).json({ ok: false, message: 'That product no longer exists.' });
    console.log(`[admin] deleted product ${req.params.id}`);
    res.json({ ok: true });
  });

  const imageUpload = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_UPLOAD_FILES, fileSize: MAX_UPLOAD_BYTES },
    fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
  }).array('images', MAX_UPLOAD_FILES);

  api.post('/products/:id/images', (req, res) => {
    const p = store.get(req.params.id);
    if (!p) return res.status(404).json({ ok: false, message: 'That product no longer exists.' });
    imageUpload(req, res, async (err) => {
      if (err) {
        const message =
          err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 15 MB.' : `Upload up to ${MAX_UPLOAD_FILES} photos at a time.`;
        return res.status(400).json({ ok: false, message });
      }
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ ok: false, message: 'Choose one or more photos (JPG, PNG or WebP).' });
      if (p.images.length + files.length > MAX_IMAGES) {
        return res.status(400).json({ ok: false, message: `A product can have up to ${MAX_IMAGES} photos.` });
      }
      let added;
      try {
        added = await savePhotos(files, store.imageDir, p.id);
      } catch (e) {
        console.error('[admin] photo upload failed', e.message);
        return res.status(400).json({ ok: false, message: "One of those files couldn't be read as a photo." });
      }
      res.json({ ok: true, product: withUrls(store.addImages(p.id, added)) });
    });
  });

  app.use('/api/admin', api);
  return {
    store,
    canCheckout,
    canBuy,
    maxQty,
    units,
    unitOf,
    unitCanBuy,
    unitCanCheckout,
    unitMaxQty,
    unitName,
    setCheckout: (fn) => {
      checkoutSection = fn;
    },
    setReviews: (r) => {
      reviews = r;
    },
  };
}

module.exports = { mountShop, parseProduct, money };
