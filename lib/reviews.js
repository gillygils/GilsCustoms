'use strict';

// Customer reviews: stored in DATA_DIR/reviews/reviews.json with photos in
// DATA_DIR/reviews/images. Customers submit them from /reviews (they wait as
// "pending" until approved in the editor), or you add them yourself.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { savePhotos, removePhotos } = require('./photos');

const STATUSES = { pending: 'Waiting for approval', published: 'Published', hidden: 'Hidden' };
const MAX_PHOTOS = 6;
const MAX_CUSTOMER_PHOTOS = 3;
const REVIEWS_CACHE = 'public, max-age=0, s-maxage=60, must-revalidate';

function createStore(dir) {
  const file = path.join(dir, 'reviews.json');
  const imageDir = path.join(dir, 'images');
  fs.mkdirSync(imageDir, { recursive: true });
  let reviews = [];
  try {
    reviews = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(reviews)) throw new Error('not a list');
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`[reviews] reviews.json could not be read (${e.message}); moved it to ${aside}`);
    }
    reviews = [];
  }
  function save() {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(reviews, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  }
  return {
    imageDir,
    all: () => reviews,
    get: (id) => reviews.find((r) => r.id === id),
    create(data) {
      const review = { id: `r_${crypto.randomBytes(5).toString('hex')}`, photos: [], featured: false, ...data, createdAt: new Date().toISOString() };
      reviews.unshift(review);
      save();
      return review;
    },
    update(id, data) {
      const review = reviews.find((r) => r.id === id);
      if (!review) return null;
      if (data.photos) {
        const keep = data.photos.map((f) => review.photos.find((p) => p.file === f)).filter(Boolean);
        removePhotos(review.photos.filter((p) => !keep.includes(p)), imageDir);
        data.photos = keep;
      }
      Object.assign(review, data);
      save();
      return review;
    },
    addPhotos(id, photos) {
      const review = reviews.find((r) => r.id === id);
      review.photos.push(...photos);
      save();
      return review;
    },
    remove(id) {
      const i = reviews.findIndex((r) => r.id === id);
      if (i < 0) return false;
      removePhotos(reviews[i].photos, imageDir);
      reviews.splice(i, 1);
      save();
      return true;
    },
  };
}

// Published reviews, featured ones first, then newest.
function published(store) {
  return store
    .all()
    .filter((r) => r.status === 'published')
    .sort((a, b) => Number(b.featured) - Number(a.featured) || String(b.date).localeCompare(String(a.date)));
}

function mountReviews(app, deps) {
  const { dataDir, auth, shell, escapeHtml: esc, clean, clientIp, rateLimited, turnstileProblem, mail, EMAIL_RE, services } = deps;
  // Shop hooks: look up a product, and whether an email has bought it.
  const getProduct = deps.getProduct || (() => null);
  const verifiedBuyer = deps.verifiedBuyer || (() => false);
  const store = createStore(path.join(dataDir, 'reviews'));
  const imageUrl = (f) => `/media/reviews/${encodeURIComponent(f)}`;
  const serviceNames = Object.values(services).map((s) => s.name);

  const stars = (n) =>
    `<span class="stars" role="img" aria-label="${n} out of 5 stars">${'★'.repeat(n)}<span class="stars-off">${'★'.repeat(5 - n)}</span></span>`;
  const when = (date) => {
    const d = new Date(`${date}T12:00:00`);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  };

  function card(r) {
    const photos = r.photos.length
      ? `<div class="review-photos">${r.photos
          .map(
            (p, i) =>
              `<a href="${imageUrl(p.file)}" target="_blank" rel="noopener"><img src="${imageUrl(p.thumb)}" alt="${esc(r.name)}'s build, photo ${i + 1}" loading="lazy" width="160" height="160"></a>`
          )
          .join('')}</div>`
      : '';
    const about = [r.vehicle, r.service].filter(Boolean).map(esc).join(' &middot; ');
    return `<article class="review-card${r.featured ? ' is-featured' : ''}">
          ${stars(r.rating)}
          <blockquote>${esc(r.text)
            .split(/\n{2,}/)
            .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
            .join('')}</blockquote>
          ${photos}
          <footer>
            <strong>${esc(r.name)}</strong>
            ${r.verified ? '<span class="verified">&#10003; Verified purchase</span>' : ''}
            ${about ? `<span>${about}</span>` : ''}
            ${r.date ? `<time datetime="${esc(r.date)}">${when(r.date)}</time>` : ''}
          </footer>
        </article>`;
  }

  // The home page shows up to three reviews you've marked "Show on home page".
  function homeSection() {
    const picks = published(store).filter((r) => r.featured).slice(0, 3);
    if (!picks.length) return '';
    return `<section class="home-reviews">
      <div class="container">
        <div class="section-head center">
          <span class="eyebrow">Reviews</span>
          <h2>What customers say</h2>
        </div>
        <div class="review-grid">
        ${picks.map(card).join('\n        ')}
        </div>
        <p style="text-align:center;margin-top:2rem"><a class="btn btn-ghost" href="/reviews">Read all reviews</a></p>
      </div>
    </section>`;
  }

  app.get('/reviews', (req, res) => {
    const list = published(store).filter((r) => !r.product);
    const avg = list.length ? list.reduce((s, r) => s + r.rating, 0) / list.length : 0;
    const summary = list.length
      ? `<p class="review-summary">${stars(Math.round(avg))} <strong>${avg.toFixed(1)}</strong> out of 5 from ${list.length} review${list.length === 1 ? '' : 's'}</p>`
      : '';
    const body = `
    <div class="container page-title" style="text-align:left;padding-bottom:0">
      <span class="eyebrow">Reviews</span>
      <h1>What customers say</h1>
      <p class="lead" style="margin-inline:0">Real words from people whose lights I've built. Had a build done? <a href="#leave">Leave a review</a>.</p>
      ${summary}
    </div>
    <section style="padding-top:2rem">
      <div class="container">
        ${
          list.length
            ? `<div class="review-grid">\n        ${list.map(card).join('\n        ')}\n        </div>`
            : `<div class="shop-empty"><h2>Reviews are on the way</h2><p>I'm collecting reviews from past builds. Had a build done? Be the first to <a href="#leave">leave one</a>.</p></div>`
        }
      </div>
    </section>
    <section class="section-alt" id="leave" style="scroll-margin-top:80px">
      <div class="container" style="max-width:820px">
        <div class="section-head center">
          <span class="eyebrow">Had a build done?</span>
          <h2>Leave a review</h2>
          <p class="lead">It means a lot, and it helps the next person decide. Reviews show up here once I've approved them.</p>
        </div>
        <form class="form-card" id="review-form" action="/api/reviews" method="post" enctype="multipart/form-data" data-contact-form>
          <input type="hidden" name="started_at" value="">
          <div class="hp" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
          <fieldset class="rating-input">
            <legend>Your rating <span class="req">*</span></legend>
            ${[5, 4, 3, 2, 1]
              .map((n) => `<input type="radio" id="rv-${n}" name="rating" value="${n}" required><label for="rv-${n}" title="${n} star${n > 1 ? 's' : ''}">★</label>`)
              .join('')}
          </fieldset>
          <div class="form-grid">
            <div class="field">
              <label for="rv-name">Name as you'd like it shown <span class="req">*</span></label>
              <input id="rv-name" name="name" type="text" required maxlength="60" placeholder="e.g. Jordan S." autocomplete="name">
            </div>
            <div class="field">
              <label for="rv-email">Email <span class="req">*</span></label>
              <input id="rv-email" name="email" type="email" required maxlength="200" autocomplete="email">
              <p class="hint">Never shown. Only so I can reach you about your review.</p>
            </div>
            <div class="field">
              <label for="rv-vehicle">Vehicle</label>
              <input id="rv-vehicle" name="vehicle" type="text" spellcheck="true" maxlength="80" placeholder="e.g. 2003 VW Golf GTI">
            </div>
            <div class="field">
              <label for="rv-service">What did I build for you?</label>
              <select id="rv-service" name="service">
                <option value="">Choose one</option>
                ${serviceNames.map((n) => `<option>${esc(n)}</option>`).join('\n                ')}
              </select>
            </div>
            <div class="field full">
              <label for="rv-text">Your review <span class="req">*</span></label>
              <textarea id="rv-text" name="text" spellcheck="true" autocapitalize="sentences" autocorrect="on" required minlength="20" maxlength="2000" placeholder="How did the build turn out? How was the process?"></textarea>
            </div>
            <div class="field full">
              <label for="rv-photos">Photos of your lights (optional)</label>
              <input id="rv-photos" name="photos" type="file" accept="image/*" multiple>
              <p class="hint">Up to ${MAX_CUSTOMER_PHOTOS} photos, 8 MB each.</p>
            </div>
          </div>
          <label class="ack" for="rv-consent">
            <input id="rv-consent" name="consent" type="checkbox" value="yes" required>
            <span>Gils Customs may show my review, name, vehicle and photos on this website.</span>
          </label>
          <div class="cf-turnstile" data-sitekey="__TURNSTILE_SITE_KEY__"></div>
          <div class="form-actions">
            <button class="btn btn-primary" type="submit">Send review</button>
            <p class="form-status" role="status" aria-live="polite"></p>
          </div>
        </form>
      </div>
    </section>`;
    res.set('Cache-Control', REVIEWS_CACHE).type('html').send(
      shell({
        title: 'Reviews | Gils Customs',
        description: 'Reviews from Gils Customs customers: custom headlights, tail lights and lighting builds.',
        body,
        current: '/reviews',
        path: '/reviews',
      })
    );
  });

  app.use(
    '/media/reviews',
    express.static(store.imageDir, { index: false, setHeaders: (res) => res.set('Cache-Control', 'public, max-age=31536000, immutable') })
  );

  // ---- Customer submissions --------------------------------------------------

  const customerUpload = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_CUSTOMER_PHOTOS, fileSize: 8 * 1024 * 1024, fields: 20 },
    fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
  }).array('photos', MAX_CUSTOMER_PHOTOS);

  app.post('/api/reviews', (req, res) => {
    const json = (status, message) => res.status(status).json({ ok: status < 400, message });
    customerUpload(req, res, async (err) => {
      if (err) {
        return json(400, err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 8 MB.' : `Please attach no more than ${MAX_CUSTOMER_PHOTOS} photos.`);
      }
      const body = req.body || {};
      if (body.website) return json(200, 'Thanks!');
      const startedAt = Number(body.started_at);
      if (startedAt && Date.now() - startedAt < deps.MIN_FILL_TIME_MS) return json(200, 'Thanks!');
      const ip = clientIp(req);
      if (rateLimited(ip)) return json(429, 'Too many messages in a short time. Please try again in a few minutes.');

      const product = body.product ? getProduct(String(body.product)) : null;
      if (body.product && (!product || product.status === 'hidden')) return json(404, 'That item is no longer listed.');
      const r = {
        product: product ? product.id : '',
        name: clean(body.name, 60),
        email: clean(body.email, 200),
        vehicle: clean(body.vehicle, 80),
        service: serviceNames.includes(body.service) ? body.service : '',
        text: clean(body.text, 2000),
        rating: Number(body.rating),
      };
      if (!r.name) return json(400, 'Please enter your name.');
      if (!EMAIL_RE.test(r.email)) return json(400, 'Please enter a valid email address.');
      if (![1, 2, 3, 4, 5].includes(r.rating)) return json(400, 'Please choose a star rating.');
      if (r.text.length < 20) return json(400, `Please write a little more${product ? '' : ' about your build'} (at least 20 characters).`);
      if (body.consent !== 'yes') return json(400, 'Please tick the box so your review can be shown.');
      const problem = await turnstileProblem(body['cf-turnstile-response'], ip);
      if (problem) {
        console.log(`[reviews] rejected a review that failed the spam check: ${problem} (${ip})`);
        return json(403, "The spam check didn't pass. Please refresh the page and try again.");
      }

      if (product) r.verified = verifiedBuyer(r.email, product.id);
      const review = store.create({ ...r, status: 'pending', source: 'customer', consent: true, date: new Date().toISOString().slice(0, 10), ip });
      if ((req.files || []).length) {
        try {
          store.addPhotos(review.id, await savePhotos(req.files, store.imageDir, review.id));
        } catch (e) {
          console.error('[reviews] photo processing failed', e.message);
        }
      }
      console.log(`[reviews] new review from ${r.email} waiting for approval`);
      if (mail.transporter) {
        const site = `${req.protocol}://${req.get('host')}`;
        mail.transporter
          .sendMail({
            from: { name: 'Gils Customs Website', address: mail.MAIL_FROM },
            to: mail.MAIL_TO,
            replyTo: { name: r.name, address: r.email },
            subject: `New review to approve: ${'★'.repeat(r.rating)} from ${r.name}`,
            text:
              `${r.name}${r.vehicle ? ` (${r.vehicle})` : ''} left a ${r.rating}-star review` +
              `${product ? ` of ${product.name}${r.verified ? ' (verified purchase)' : ''}` : r.service ? ` for: ${r.service}` : ''}.\n\n${r.text}\n\n` +
              `It's waiting for your approval in the shop editor: ${site}/admin#reviews`,
          })
          .catch((e) => console.error('[reviews] notification email failed', e.message));
      }
      json(200, `Thanks! Your review will show ${product ? 'on the item page' : 'here'} once I've approved it.`);
    });
  });

  // ---- Editor API ------------------------------------------------------------------

  function parseReview(body) {
    const errors = [];
    const d = {
      name: clean(body.name, 60),
      vehicle: clean(body.vehicle, 80),
      service: clean(body.service, 60),
      text: clean(body.text, 2000),
      rating: Number(body.rating),
      status: Object.hasOwn(STATUSES, body.status) ? body.status : 'pending',
      featured: body.featured === true,
      product: body.product && getProduct(String(body.product)) ? String(body.product) : '',
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : new Date().toISOString().slice(0, 10),
    };
    if (!d.name) errors.push('Add the customer\'s name.');
    if (!d.text) errors.push('Add the review text.');
    if (![1, 2, 3, 4, 5].includes(d.rating)) errors.push('Choose 1 to 5 stars.');
    if (typeof body.verified === 'boolean') d.verified = body.verified;
    if (Array.isArray(body.photos)) d.photos = body.photos.filter((f) => typeof f === 'string');
    return { errors, d };
  }
  const withUrls = (r) => ({ ...r, photos: r.photos.map((p) => ({ ...p, url: imageUrl(p.file), thumbUrl: imageUrl(p.thumb) })) });

  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '100kb' }));
  api.get('/', (req, res) => res.json({ ok: true, reviews: store.all().map(withUrls) }));
  api.post('/', (req, res) => {
    const { errors, d } = parseReview(req.body || {});
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    delete d.photos;
    res.status(201).json({ ok: true, review: withUrls(store.create({ ...d, source: 'admin' })) });
  });
  api.put('/:id', (req, res) => {
    if (!store.get(req.params.id)) return res.status(404).json({ ok: false, message: 'That review no longer exists.' });
    const { errors, d } = parseReview(req.body || {});
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    res.json({ ok: true, review: withUrls(store.update(req.params.id, d)) });
  });
  api.delete('/:id', (req, res) => {
    if (!store.remove(req.params.id)) return res.status(404).json({ ok: false, message: 'That review no longer exists.' });
    res.json({ ok: true });
  });
  const adminUpload = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_PHOTOS, fileSize: 15 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
  }).array('images', MAX_PHOTOS);
  api.post('/:id/photos', (req, res) => {
    const r = store.get(req.params.id);
    if (!r) return res.status(404).json({ ok: false, message: 'That review no longer exists.' });
    adminUpload(req, res, async (err) => {
      if (err) return res.status(400).json({ ok: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 15 MB.' : `Up to ${MAX_PHOTOS} photos.` });
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ ok: false, message: 'Choose one or more photos.' });
      if (r.photos.length + files.length > MAX_PHOTOS) return res.status(400).json({ ok: false, message: `A review can have up to ${MAX_PHOTOS} photos.` });
      try {
        res.json({ ok: true, review: withUrls(store.addPhotos(r.id, await savePhotos(files, store.imageDir, r.id))) });
      } catch (e) {
        res.status(400).json({ ok: false, message: "One of those files couldn't be read as a photo." });
      }
    });
  });
  app.use('/api/admin/reviews', api);

  // ---- Reviews on product pages ------------------------------------------------

  const forProduct = (id) => published(store).filter((r) => r.product === id);
  function productSummary(id) {
    const list = forProduct(id);
    return { count: list.length, avg: list.length ? list.reduce((s, r) => s + r.rating, 0) / list.length : 0 };
  }
  // Small stars + count for shop cards.
  function productBadge(id) {
    const { count, avg } = productSummary(id);
    if (!count) return '';
    return `<span class="card-rating">${stars(Math.round(avg))} <span>${avg.toFixed(1)} (${count})</span></span>`;
  }
  function productSection(p) {
    const list = forProduct(p.id);
    const { count, avg } = productSummary(p.id);
    return `<section class="product-reviews" id="reviews">
      <div class="product-reviews-head">
        <h2>Reviews</h2>
        ${
          count
            ? `<p class="review-summary">${stars(Math.round(avg))} <strong>${avg.toFixed(1)}</strong> out of 5 &middot; ${count} review${count > 1 ? 's' : ''}</p>`
            : '<p class="muted">No reviews yet. Bought one? Be the first to share how it turned out.</p>'
        }
      </div>
      ${count ? `<div class="review-grid">${list.map(card).join('\n')}</div>` : ''}
      <details class="write-review"${count ? '' : ' open'}>
        <summary class="btn btn-ghost">Write a review</summary>
        <form class="form-card" id="review-form" action="/api/reviews" method="post" enctype="multipart/form-data" data-contact-form>
          <input type="hidden" name="product" value="${esc(p.id)}">
          <input type="hidden" name="started_at" value="">
          <div class="hp" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
          <fieldset class="rating-input">
            <legend>Your rating <span class="req">*</span></legend>
            ${[5, 4, 3, 2, 1]
              .map((n) => `<input type="radio" id="rv-${n}" name="rating" value="${n}" required><label for="rv-${n}" title="${n} star${n > 1 ? 's' : ''}">★</label>`)
              .join('')}
          </fieldset>
          <div class="form-grid">
            <div class="field">
              <label for="rv-name">Name as you'd like it shown <span class="req">*</span></label>
              <input id="rv-name" name="name" type="text" required maxlength="60" placeholder="e.g. Jordan S." autocomplete="name">
            </div>
            <div class="field">
              <label for="rv-email">Email <span class="req">*</span></label>
              <input id="rv-email" name="email" type="email" required maxlength="200" autocomplete="email">
              <p class="hint">Never shown. Use the email you ordered with to get a "Verified purchase" badge.</p>
            </div>
            <div class="field full">
              <label for="rv-vehicle">Vehicle</label>
              <input id="rv-vehicle" name="vehicle" type="text" spellcheck="true" maxlength="80" placeholder="e.g. 2021 Yamaha MT-07">
            </div>
            <div class="field full">
              <label for="rv-text">Your review <span class="req">*</span></label>
              <textarea id="rv-text" name="text" spellcheck="true" autocapitalize="sentences" autocorrect="on" required minlength="20" maxlength="2000" placeholder="How does it look and work? How was install?"></textarea>
            </div>
            <div class="field full">
              <label for="rv-photos">Photos (optional)</label>
              <input id="rv-photos" name="photos" type="file" accept="image/*" multiple>
              <p class="hint">Up to ${MAX_CUSTOMER_PHOTOS} photos, 8 MB each.</p>
            </div>
          </div>
          <label class="ack" for="rv-consent">
            <input id="rv-consent" name="consent" type="checkbox" value="yes" required>
            <span>Gils Customs may show my review, name, vehicle and photos on this website.</span>
          </label>
          <div class="cf-turnstile" data-sitekey="__TURNSTILE_SITE_KEY__"></div>
          <div class="form-actions">
            <button class="btn btn-primary" type="submit">Send review</button>
            <p class="form-status" role="status" aria-live="polite"></p>
          </div>
        </form>
      </details>
    </section>`;
  }

  return { store, homeSection, productSection, productSummary, productBadge };
}

module.exports = { mountReviews };
