'use strict';

// Build gallery: write-ups of finished builds with photos, at /builds and
// /builds/<name>. Managed in the editor's Builds tab. Drafts are only
// visible to you; the gallery page isn't in the menu until you add it.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const { savePhotos, removePhotos } = require('./photos');

const MAX_PHOTOS = 24;
const MAX_UPLOAD_FILES = 8;
const PAGE_CACHE = 'public, max-age=0, s-maxage=60, must-revalidate';

function createStore(dir) {
  const file = path.join(dir, 'builds.json');
  const imageDir = path.join(dir, 'images');
  fs.mkdirSync(imageDir, { recursive: true });
  let builds = [];
  try {
    builds = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const aside = `${file}.damaged-${Date.now()}`;
      fs.renameSync(file, aside);
      console.error(`[builds] builds.json could not be read (${e.message}); moved it to ${aside}`);
    }
  }
  function save() {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(builds, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  }
  function uniqueSlug(title, exceptId) {
    const base =
      title
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[^\w\s-]/g, '')
        .replace(/[\s_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 70) || 'build';
    let slug = base;
    for (let n = 2; builds.some((b) => b.slug === slug && b.id !== exceptId); n++) slug = `${base}-${n}`;
    return slug;
  }
  return {
    imageDir,
    all: () => builds,
    get: (id) => builds.find((b) => b.id === id),
    bySlug: (slug) => builds.find((b) => b.slug === slug),
    create(data) {
      const now = new Date().toISOString();
      const b = { id: `b_${crypto.randomBytes(5).toString('hex')}`, slug: uniqueSlug(data.title), ...data, images: [], createdAt: now, updatedAt: now };
      builds.unshift(b);
      save();
      return b;
    },
    update(id, data) {
      const b = builds.find((x) => x.id === id);
      if (data.images) {
        const keep = b.images.filter((img) => data.images.includes(img.file));
        keep.sort((x, y) => data.images.indexOf(x.file) - data.images.indexOf(y.file));
        // Photo credits, e.g. "Jordan S." or "@jordan_gti".
        if (data.credits) {
          for (const img of keep) {
            if (Object.hasOwn(data.credits, img.file)) img.credit = data.credits[img.file];
          }
        }
        removePhotos(
          b.images.filter((img) => !keep.includes(img)),
          imageDir
        );
        data.images = keep;
      }
      delete data.credits;
      // A draft's address follows its title; once published it stays put.
      if (data.title && b.status !== 'published') data.slug = uniqueSlug(data.title, id);
      Object.assign(b, data, { updatedAt: new Date().toISOString() });
      save();
      return b;
    },
    addImages(id, images) {
      const b = builds.find((x) => x.id === id);
      b.images.push(...images);
      b.updatedAt = new Date().toISOString();
      save();
      return b;
    },
    remove(id) {
      const b = builds.find((x) => x.id === id);
      if (!b) return false;
      removePhotos(b.images, imageDir);
      builds = builds.filter((x) => x.id !== id);
      save();
      return true;
    },
  };
}

// "https://youtu.be/abc" or "youtube.com/watch?v=abc" -> "abc"
function youtubeId(url) {
  const m = String(url || '').match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/);
  return m ? m[1] : '';
}

function parseBuild(body, clean) {
  const errors = [];
  const text = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim().slice(0, max) : '');
  const d = {
    title: clean(body.title, 120),
    vehicle: clean(body.vehicle, 80),
    service: clean(body.service, 80),
    date: /^\d{4}-\d{2}(-\d{2})?$/.test(String(body.date || '')) ? body.date : new Date().toISOString().slice(0, 10),
    status: body.status === 'published' ? 'published' : 'draft',
    summary: text(body.summary, 300),
    story: text(body.story, 8000),
    video: clean(body.video, 200),
  };
  if (!d.title) errors.push('Give the build a title.');
  if (d.video && !youtubeId(d.video)) errors.push('The video link should be a YouTube link.');
  if (Array.isArray(body.images)) d.images = body.images.filter((f) => typeof f === 'string');
  if (body.credits && typeof body.credits === 'object') {
    d.credits = {};
    for (const [file, credit] of Object.entries(body.credits)) if (typeof credit === 'string') d.credits[file] = clean(credit, 80);
  }
  return { errors, d };
}

function mountBuilds(app, { dataDir, auth, shell, escapeHtml: esc, clean }) {
  const store = createStore(path.join(dataDir, 'builds'));
  const imageUrl = (f) => `/media/builds/${encodeURIComponent(f)}`;
  const published = () =>
    store
      .all()
      .filter((b) => b.status === 'published')
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const when = (date) => {
    const [y, m] = String(date).split('-').map(Number);
    return y && m ? new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : '';
  };
  const paragraphs = (t) =>
    t
      .split(/\n{2,}/)
      .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
      .join('\n');
  const about = (b) => [b.vehicle, b.service].filter(Boolean).map(esc).join(' &middot; ');
  // "Photo: Jordan S." -- an @handle links to Instagram.
  const creditHtml = (credit) => {
    if (!credit) return '';
    const handle = credit.match(/^@([A-Za-z0-9._]{1,30})$/);
    return handle
      ? `Photo: <a href="https://www.instagram.com/${handle[1]}/" target="_blank" rel="noopener">${esc(credit)}</a>`
      : `Photo: ${esc(credit)}`;
  };

  app.use('/media/builds', express.static(store.imageDir, { index: false, setHeaders: (res) => res.set('Cache-Control', 'public, max-age=31536000, immutable') }));

  app.get('/builds', (req, res) => {
    const list = published();
    const body = `
    <div class="container page-title" style="text-align:left;padding-bottom:0">
      <span class="eyebrow">Builds</span>
      <h1>Recent builds</h1>
      <p class="lead" style="margin-inline:0">Headlights, tail lights and custom lighting from the shop, with photos and the story behind each one. Want something like these? <a href="/pricing">See services &amp; pricing</a>.</p>
    </div>
    <section style="padding-top:2rem">
      <div class="container">
        ${
          list.length
            ? `<div class="shop-grid build-grid">${list
                .map((b) => {
                  const cover = b.images[0];
                  return `<a class="product-card" href="/builds/${esc(b.slug)}">
          <div class="product-thumb">${
            cover
              ? `<img src="${imageUrl(cover.thumb)}" alt="${esc(b.title)}" loading="lazy" width="640" height="${Math.round((640 * cover.h) / cover.w) || 640}">`
              : '<span class="product-noimg">Photos coming soon</span>'
          }</div>
          <div class="product-info">
            ${about(b) ? `<span class="product-cat">${about(b)}</span>` : ''}
            <h2>${esc(b.title)}</h2>
            ${b.summary ? `<p class="build-summary">${esc(b.summary)}</p>` : ''}
          </div>
        </a>`;
                })
                .join('\n')}</div>`
            : '<div class="shop-empty"><h2>Builds coming soon</h2><p>Follow <a href="https://www.instagram.com/gilscustoms/" target="_blank" rel="noopener">@gilscustoms</a> for the latest in the meantime.</p></div>'
        }
      </div>
    </section>`;
    res.set('Cache-Control', PAGE_CACHE).type('html').send(
      shell({
        title: 'Builds | Gils Customs',
        description: 'Recent custom headlight, tail light and lighting builds from Gils Customs, with photos.',
        body,
        current: '/builds',
        // Kept out of search results until there's something to show.
        noindex: !list.length,
        path: '/builds',
        breadcrumbs: [
          ['Home', '/'],
          ['Builds', '/builds'],
        ],
      })
    );
  });

  app.get('/builds/:slug', (req, res, next) => {
    const b = store.bySlug(req.params.slug);
    // Drafts can be previewed by you while logged in to the editor.
    const preview = b && b.status !== 'published' && auth.isAdmin(req);
    if (!b || (b.status !== 'published' && !preview)) return next();
    const imgs = b.images;
    const gallery = imgs.length
      ? `<div class="gallery-main"><img id="gallery-main" src="${imageUrl(imgs[0].file)}" alt="${esc(b.title)}" width="${imgs[0].w}" height="${imgs[0].h}" fetchpriority="high"></div>
          <p class="photo-credit" id="gallery-credit"${imgs[0].credit ? '' : ' hidden'}>${creditHtml(imgs[0].credit)}</p>
          ${
            imgs.length > 1
              ? `<div class="gallery-thumbs">${imgs
                  .map(
                    (img, i) =>
                      `<a href="${imageUrl(img.file)}" data-full="${imageUrl(img.file)}" data-w="${img.w}" data-h="${img.h}" data-credit="${esc(creditHtml(img.credit))}"${i === 0 ? ' aria-current="true"' : ''}><img src="${imageUrl(img.thumb)}" alt="${esc(b.title)} photo ${i + 1}" loading="lazy" width="120" height="120"></a>`
                  )
                  .join('')}</div>`
              : ''
          }`
      : '';
    const vid = youtubeId(b.video);
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'Article',
      headline: b.title,
      description: b.summary || b.story.slice(0, 200),
      image: imgs.map((img) => imageUrl(img.file)),
      datePublished: b.date,
      dateModified: b.updatedAt,
      author: { '@type': 'Organization', name: 'Gils Customs' },
    };
    const body = `
    <div class="container product-page build-page">
      <a class="back-link" href="/builds">&larr; All builds</a>
      ${preview ? '<p class="test-mode">Draft preview: only you can see this page until you publish it.</p>' : ''}
      <header class="build-head">
        ${about(b) ? `<span class="eyebrow">${about(b)}</span>` : ''}
        <h1>${esc(b.title)}</h1>
        ${b.date ? `<p class="muted">${when(b.date)}</p>` : ''}
      </header>
      ${gallery ? `<div class="product-gallery build-gallery">${gallery}</div>` : ''}
      <div class="build-story">
        ${b.summary ? `<p class="lead">${esc(b.summary)}</p>` : ''}
        ${paragraphs(b.story)}
        ${
          vid
            ? `<a class="build-video" href="https://www.youtube.com/watch?v=${vid}" target="_blank" rel="noopener"><img src="https://i.ytimg.com/vi/${vid}/hqdefault.jpg" alt="Watch the video on YouTube" loading="lazy" width="480" height="360"><span>&#9654; Watch the video on YouTube</span></a>`
            : ''
        }
        <div class="build-cta">
          <h2>Want something like this?</h2>
          <p>Every build is designed for your vehicle. Tell me what you have in mind.</p>
          <a class="btn btn-primary" href="/pricing">See services &amp; pricing</a>
          <a class="btn btn-ghost" href="/contact-us">Send me a message</a>
        </div>
      </div>
    </div>
    <script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
    res
      .set('Cache-Control', preview ? 'no-store, private' : PAGE_CACHE)
      .type('html')
      .send(
        shell({
          title: `${esc(b.title)} | Gils Customs Builds`,
          description: esc((b.summary || b.story || `${b.title} by Gils Customs.`).slice(0, 155)),
          body,
          current: '/builds',
          noindex: preview,
          path: `/builds/${encodeURIComponent(b.slug)}`,
          image: imgs[0] ? imageUrl(imgs[0].file) : undefined,
          type: 'article',
          breadcrumbs: [
            ['Home', '/'],
            ['Builds', '/builds'],
            [b.title, `/builds/${encodeURIComponent(b.slug)}`],
          ],
        })
      );
  });

  // ---- Editor API ----------------------------------------------------------

  const withUrls = (b) => ({ ...b, url: `/builds/${b.slug}`, images: b.images.map((img) => ({ ...img, url: imageUrl(img.file), thumbUrl: imageUrl(img.thumb) })) });
  const api = express.Router();
  api.use(auth.guardApi);
  api.use(express.json({ limit: '100kb' }));
  api.get('/', (req, res) => res.json({ ok: true, builds: store.all().map(withUrls) }));
  api.post('/', (req, res) => {
    const { errors, d } = parseBuild(req.body || {}, clean);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    delete d.images;
    res.status(201).json({ ok: true, build: withUrls(store.create(d)) });
  });
  api.put('/:id', (req, res) => {
    if (!store.get(req.params.id)) return res.status(404).json({ ok: false, message: 'That build no longer exists.' });
    const { errors, d } = parseBuild(req.body || {}, clean);
    if (errors.length) return res.status(400).json({ ok: false, message: errors.join(' ') });
    res.json({ ok: true, build: withUrls(store.update(req.params.id, d)) });
  });
  api.delete('/:id', (req, res) => {
    if (!store.remove(req.params.id)) return res.status(404).json({ ok: false, message: 'That build no longer exists.' });
    res.json({ ok: true });
  });
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: MAX_UPLOAD_FILES, fileSize: 15 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, /^image\//.test(file.mimetype)),
  }).array('images', MAX_UPLOAD_FILES);
  api.post('/:id/images', (req, res) => {
    const b = store.get(req.params.id);
    if (!b) return res.status(404).json({ ok: false, message: 'That build no longer exists.' });
    upload(req, res, async (err) => {
      if (err) return res.status(400).json({ ok: false, message: err.code === 'LIMIT_FILE_SIZE' ? 'Each photo must be under 15 MB.' : `Upload up to ${MAX_UPLOAD_FILES} photos at a time.` });
      const files = req.files || [];
      if (!files.length) return res.status(400).json({ ok: false, message: 'Choose one or more photos (JPG, PNG or WebP).' });
      if (b.images.length + files.length > MAX_PHOTOS) return res.status(400).json({ ok: false, message: `A build can have up to ${MAX_PHOTOS} photos.` });
      try {
        res.json({ ok: true, build: withUrls(store.addImages(b.id, await savePhotos(files, store.imageDir, b.id))) });
      } catch (e) {
        res.status(400).json({ ok: false, message: "One of those files couldn't be read as a photo." });
      }
    });
  });
  app.use('/api/admin/builds', api);

  return { store, published };
}

module.exports = { mountBuilds, youtubeId };
