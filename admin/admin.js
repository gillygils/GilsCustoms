(function () {
  'use strict';

  var STATUS = { active: 'Available', 'sold-out': 'Sold out', hidden: 'Hidden' };
  var products = [];
  var current = null; // the product being edited, or {} for a new one
  var photos = []; // photo list being edited (saved photos only)
  var dirty = false;

  var $ = function (id) {
    return document.getElementById(id);
  };
  var form = $('product-form');
  var list = $('product-list');

  // ---- Talking to the server ----------------------------------------------

  function api(method, url, body, isForm) {
    var opts = { method: method, headers: { 'X-GC-Admin': '1' }, credentials: 'same-origin' };
    if (body && !isForm) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    } else if (body) {
      opts.body = body;
    }
    return fetch(url, opts).then(function (res) {
      if (res.status === 401) {
        location.href = '/admin';
        throw new Error('Please log in again.');
      }
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.message || 'Something went wrong.');
        return data;
      });
    });
  }

  function money(cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 });
  }

  function say(msg, ok) {
    var el = $('status');
    el.textContent = msg;
    el.className = 'form-status ' + (ok ? 'ok' : 'err');
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---- Product list -------------------------------------------------------

  function renderList() {
    list.textContent = '';
    $('list-empty').hidden = products.length > 0;
    products.forEach(function (p, i) {
      var li = el('li', 'p-item' + (current && current.id === p.id ? ' is-current' : ''));
      var open = el('button', 'p-open');
      open.type = 'button';
      var thumb = el('img', 'p-thumb');
      thumb.alt = '';
      if (p.images[0]) thumb.src = p.images[0].thumbUrl;
      var text = el('span', 'p-text');
      text.appendChild(el('span', 'p-name', p.name));
      var meta = el('span', 'p-meta', money(p.priceCents));
      meta.appendChild(el('span', 'pill ' + p.status, STATUS[p.status]));
      text.appendChild(meta);
      open.appendChild(thumb);
      open.appendChild(text);
      open.addEventListener('click', function () {
        edit(p);
      });

      var move = el('span', 'p-move');
      [
        ['▲', -1, 'Move up'],
        ['▼', 1, 'Move down'],
      ].forEach(function (b) {
        var btn = el('button', 'icon-btn', b[0]);
        btn.type = 'button';
        btn.setAttribute('aria-label', b[2] + ': ' + p.name);
        btn.disabled = (b[1] < 0 && i === 0) || (b[1] > 0 && i === products.length - 1);
        btn.addEventListener('click', function () {
          var j = i + b[1];
          products.splice(j, 0, products.splice(i, 1)[0]);
          renderList();
          api('PUT', '/api/admin/products/order', {
            ids: products.map(function (x) {
              return x.id;
            }),
          }).catch(function (e) {
            alertList(e.message);
          });
        });
        move.appendChild(btn);
      });
      li.appendChild(open);
      li.appendChild(move);
      list.appendChild(li);
    });

    var cats = $('categories');
    cats.textContent = '';
    products
      .map(function (p) {
        return p.category;
      })
      .filter(function (c, i, all) {
        return c && all.indexOf(c) === i;
      })
      .forEach(function (c) {
        var o = document.createElement('option');
        o.value = c;
        cats.appendChild(o);
      });
  }

  function alertList(msg) {
    var p = el('p', 'form-status err', msg);
    list.parentNode.insertBefore(p, list);
    setTimeout(function () {
      p.remove();
    }, 6000);
  }

  // ---- Editor -------------------------------------------------------------

  function confirmLeave() {
    return !dirty || window.confirm === undefined || window.confirm('You have unsaved changes. Leave them?');
  }

  function edit(p) {
    if (!confirmLeave()) return;
    current = p || {};
    var isNew = !current.id;
    $('welcome').hidden = true;
    $('editor').hidden = false;
    $('editor-title').textContent = isNew ? 'New product' : current.name;
    form.elements.name.value = current.name || '';
    form.elements.price.value = current.priceCents != null ? (current.priceCents / 100).toFixed(current.priceCents % 100 ? 2 : 0) : '';
    form.elements.category.value = current.category || '';
    form.elements.status.value = current.status || 'active';
    form.elements.stock.value = current.stock != null ? current.stock : '';
    form.elements.description.value = current.description || '';
    var box = current.box || {};
    form.elements.weightOz.value = current.weightOz != null ? current.weightOz : '';
    form.elements.boxLength.value = box.length != null ? box.length : '';
    form.elements.boxWidth.value = box.width != null ? box.width : '';
    form.elements.boxHeight.value = box.height != null ? box.height : '';
    photos = (current.images || []).slice();
    renderPhotos();
    var view = $('view-link');
    view.hidden = isNew || current.status === 'hidden';
    if (!view.hidden) view.href = '/shop/' + encodeURIComponent(current.slug);
    $('delete').hidden = isNew;
    resetDelete();
    say('', true);
    dirty = false;
    renderList();
    if (window.innerWidth < 860) $('editor').scrollIntoView({ behavior: 'smooth' });
    form.elements.name.focus({ preventScroll: true });
  }

  function renderPhotos() {
    var grid = $('photo-grid');
    grid.textContent = '';
    photos.forEach(function (img, i) {
      var li = el('li', 'photo');
      var pic = el('img');
      pic.src = img.thumbUrl;
      pic.alt = 'Photo ' + (i + 1);
      li.appendChild(pic);
      if (i === 0) li.appendChild(el('span', 'cover', 'Cover'));
      var tools = el('div', 'photo-tools');
      [
        ['◀', 'Move earlier', i === 0, function () { swap(i, i - 1); }],
        ['✕', 'Remove photo', false, function () { photos.splice(i, 1); changed(); renderPhotos(); }],
        ['▶', 'Move later', i === photos.length - 1, function () { swap(i, i + 1); }],
      ].forEach(function (b) {
        var btn = el('button', 'icon-btn' + (b[0] === '✕' ? ' remove' : ''), b[0]);
        btn.type = 'button';
        btn.setAttribute('aria-label', b[1]);
        btn.disabled = b[2];
        btn.addEventListener('click', b[3]);
        tools.appendChild(btn);
      });
      li.appendChild(tools);
      grid.appendChild(li);
    });
    var saved = Boolean(current && current.id);
    $('drop').classList.toggle('disabled', !saved);
    $('f-photos').disabled = !saved;
    $('drop-text').innerHTML = saved
      ? '<strong>Add photos</strong>: click or drag them here'
      : 'Save the product first, then add photos.';
  }

  function swap(a, b) {
    var t = photos[a];
    photos[a] = photos[b];
    photos[b] = t;
    changed();
    renderPhotos();
  }

  function changed() {
    dirty = true;
    say('Unsaved changes', true);
  }

  form.addEventListener('input', function (e) {
    // Picking photos uploads them right away; it isn't an unsaved edit.
    if (e.target.id !== 'f-photos') changed();
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var body = {
      name: form.elements.name.value,
      price: form.elements.price.value,
      category: form.elements.category.value,
      status: form.elements.status.value,
      stock: form.elements.stock.value,
      description: form.elements.description.value,
      weightOz: form.elements.weightOz.value,
      boxLength: form.elements.boxLength.value,
      boxWidth: form.elements.boxWidth.value,
      boxHeight: form.elements.boxHeight.value,
    };
    var isNew = !current.id;
    if (!isNew) {
      body.images = photos.map(function (img) {
        return img.file;
      });
    }
    $('save').disabled = true;
    say('Saving...', true);
    api(isNew ? 'POST' : 'PUT', isNew ? '/api/admin/products' : '/api/admin/products/' + current.id, body)
      .then(function (data) {
        if (isNew) products.unshift(data.product);
        else products[products.indexOf(current)] = data.product;
        dirty = false;
        edit(data.product);
        say(isNew ? 'Saved. Now add some photos.' : 'Saved. The shop updates within about a minute.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      })
      .finally(function () {
        $('save').disabled = false;
      });
  });

  // ---- Photo upload -------------------------------------------------------

  function upload(files) {
    if (!current || !current.id || !files.length) return;
    if (dirty) {
      say('Save your other changes first, then add photos.', false);
      return;
    }
    var data = new FormData();
    Array.prototype.forEach.call(files, function (f) {
      data.append('images', f);
    });
    say('Uploading ' + files.length + ' photo' + (files.length > 1 ? 's' : '') + '...', true);
    api('POST', '/api/admin/products/' + current.id + '/images', data, true)
      .then(function (res) {
        products[products.indexOf(current)] = res.product;
        edit(res.product);
        say('Photos added.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      })
      .finally(function () {
        $('f-photos').value = '';
      });
  }

  $('f-photos').addEventListener('change', function () {
    upload(this.files);
  });
  var drop = $('drop');
  ['dragenter', 'dragover'].forEach(function (t) {
    drop.addEventListener(t, function (e) {
      e.preventDefault();
      drop.classList.add('over');
    });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    drop.addEventListener(t, function (e) {
      e.preventDefault();
      drop.classList.remove('over');
    });
  });
  drop.addEventListener('drop', function (e) {
    upload(e.dataTransfer.files);
  });

  // ---- Delete (click twice) -----------------------------------------------

  var deleteTimer;
  function resetDelete() {
    clearTimeout(deleteTimer);
    $('delete').classList.remove('confirm');
    $('delete').textContent = 'Delete product';
  }
  $('delete').addEventListener('click', function () {
    var btn = this;
    if (!btn.classList.contains('confirm')) {
      btn.classList.add('confirm');
      btn.textContent = 'Click again to delete for good';
      deleteTimer = setTimeout(resetDelete, 4000);
      return;
    }
    resetDelete();
    api('DELETE', '/api/admin/products/' + current.id)
      .then(function () {
        products.splice(products.indexOf(current), 1);
        current = null;
        dirty = false;
        $('editor').hidden = true;
        $('welcome').hidden = false;
        renderList();
      })
      .catch(function (err) {
        say(err.message, false);
      });
  });

  $('new-product').addEventListener('click', function () {
    edit(null);
  });

  window.addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // ---- Tabs (#products / #reviews) ----------------------------------------

  function showTab() {
    var tabs = ['products', 'reviews', 'orders', 'quotes', 'settings'];
    var tab = location.hash.slice(1);
    if (tabs.indexOf(tab) < 0) tab = 'products';
    tabs.forEach(function (t) {
      $('tab-' + t).hidden = t !== tab;
      $('tab-btn-' + t).setAttribute('aria-selected', String(t === tab));
    });
    document.dispatchEvent(new CustomEvent('admin:tab', { detail: tab }));
  }
  window.addEventListener('hashchange', showTab);
  showTab();

  // Shared with admin-reviews.js
  window.gcAdmin = { api: api, el: el, showTab: showTab };

  api('GET', '/api/admin/products')
    .then(function (data) {
      products = data.products;
      renderList();
    })
    .catch(function (e) {
      alertList(e.message);
    });
})();
