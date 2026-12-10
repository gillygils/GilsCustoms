(function () {
  'use strict';

  // Reviews tab of the editor. Uses the helpers admin.js shares.
  var api = window.gcAdmin.api;
  var el = window.gcAdmin.el;
  var STATUS = { pending: 'Waiting', published: 'Published', hidden: 'Hidden' };
  var SERVICES = [
    'Headlight retrofit',
    'Headlight retrofit + halos or sequential',
    'Headlight redesign',
    'Tail light retrofit (OEM+)',
    'Tail light redesign',
    'Fog light retrofit',
    'Fog light redesign',
    'Custom PCB design',
    'Full redesign: headlights + tail lights',
    'Motorcycle lighting',
    'Off-road / ATV lighting',
  ];
  var reviews = [];
  var current = null;
  var photos = [];
  var dirty = false;

  var $ = function (id) {
    return document.getElementById(id);
  };
  var form = $('review-form');
  var list = $('review-list');

  SERVICES.forEach(function (s) {
    var o = document.createElement('option');
    o.value = s;
    $('rv-services').appendChild(o);
  });

  // Shop items, for reviews left on an item page.
  var productNames = {};
  window.gcAdmin.api('GET', '/api/admin/products').then(function (d) {
    var sel = $('r-product');
    d.products.forEach(function (p) {
      productNames[p.id] = p.name;
      var o = el('option', null, p.name + (p.status === 'hidden' ? ' (hidden)' : ''));
      o.value = p.id;
      sel.appendChild(o);
    });
    if (current) sel.value = current.product || '';
    renderList();
  });

  // ---- Spell check (Check spelling button) --------------------------------

  var spellList = $('r-spell-list');
  function spellSay(msg, ok) {
    $('r-spell-msg').textContent = msg;
    $('r-spell-msg').className = 'form-status ' + (ok ? 'ok' : 'err');
  }
  function clearSpell() {
    spellList.textContent = '';
    spellList.hidden = true;
    spellSay('', true);
  }
  // Replaces whole words only, keeping everything else as typed.
  function replaceWord(text, word, fix) {
    var safe = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return text.replace(new RegExp('(^|[^A-Za-z\'])' + safe + '(?=$|[^A-Za-z])', 'g'), function (m, before) {
      return before + fix;
    });
  }
  // Keeps the count right as typos are fixed.
  function left() {
    var n = spellList.children.length;
    if (!n) {
      clearSpell();
      spellSay('All fixed. Remember to save.', true);
    } else spellSay(n + ' thing' + (n > 1 ? 's' : '') + ' to check:', false);
  }
  function runSpell() {
    var box = form.elements.text;
    spellSay('Checking...', true);
    api('POST', '/api/admin/spellcheck', { text: box.value })
      .then(function (d) {
        spellList.textContent = '';
        if (!d.mistakes.length) {
          spellList.hidden = true;
          spellSay('No spelling or grammar mistakes found.', true);
          return;
        }
        spellSay(d.mistakes.length + ' thing' + (d.mistakes.length > 1 ? 's' : '') + ' to check:', false);
        d.mistakes.forEach(function (m) {
          var li = el('li');
          li.appendChild(el('strong', null, m.word));
          if (!m.suggestions.length) li.appendChild(el('span', 'muted', ' no suggestions'));
          if (m.note) li.appendChild(el('span', 'spell-note', m.note));
          m.suggestions.forEach(function (fix) {
            var b = el('button', 'link-btn spell-fix', fix);
            b.type = 'button';
            b.title = 'Change "' + m.word + '" to "' + fix + '"';
            b.addEventListener('click', function () {
              box.value = replaceWord(box.value, m.word, fix);
              changed();
              li.remove();
              left();
            });
            li.appendChild(b);
          });
          if (m.note) {
            // Mixed-up words: it may be right as written, so just dismiss it.
            var ignore = el('button', 'link-btn spell-add', 'Ignore');
            ignore.type = 'button';
            ignore.addEventListener('click', function () {
              li.remove();
              left();
            });
            li.appendChild(ignore);
            spellList.appendChild(li);
            return;
          }
          var add = el('button', 'link-btn spell-add', 'Add to dictionary');
          add.type = 'button';
          add.addEventListener('click', function () {
            api('POST', '/api/admin/spellcheck/words', { word: m.word })
              .then(function () {
                li.remove();
                left();
              })
              .catch(function (e) {
                spellSay(e.message, false);
              });
          });
          li.appendChild(add);
          spellList.appendChild(li);
        });
        spellList.hidden = false;
      })
      .catch(function (e) {
        spellSay(e.message, false);
      });
  }
  $('r-spell').addEventListener('click', runSpell);

  function say(msg, ok) {
    $('rv-status').textContent = msg;
    $('rv-status').className = 'form-status ' + (ok ? 'ok' : 'err');
  }

  // Waiting reviews first, then newest.
  function sorted() {
    return reviews.slice().sort(function (a, b) {
      return (b.status === 'pending') - (a.status === 'pending') || String(b.date).localeCompare(String(a.date));
    });
  }

  function renderList() {
    list.textContent = '';
    $('rv-list-empty').hidden = reviews.length > 0;
    var pending = reviews.filter(function (r) {
      return r.status === 'pending';
    }).length;
    $('pending-count').hidden = !pending;
    $('pending-count').textContent = pending;
    sorted().forEach(function (r) {
      var li = el('li', 'p-item' + (current && current.id === r.id ? ' is-current' : ''));
      var open = el('button', 'p-open');
      open.type = 'button';
      var thumb = el('img', 'p-thumb');
      thumb.alt = '';
      if (r.photos[0]) thumb.src = r.photos[0].thumbUrl;
      var text = el('span', 'p-text');
      text.appendChild(el('span', 'p-name', r.name + (r.featured ? ' (home page)' : '')));
      if (r.product) text.appendChild(el('span', 'p-meta', 'On: ' + (productNames[r.product] || 'a shop item') + (r.verified ? ' ✓' : '')));
      var meta = el('span', 'p-meta');
      meta.appendChild(el('span', 'p-stars', '★'.repeat(r.rating)));
      meta.appendChild(el('span', 'pill ' + r.status, STATUS[r.status]));
      text.appendChild(meta);
      open.appendChild(thumb);
      open.appendChild(text);
      open.addEventListener('click', function () {
        edit(r);
      });
      li.appendChild(open);
      list.appendChild(li);
    });
  }

  function edit(r) {
    if (dirty && !window.confirm('You have unsaved changes. Leave them?')) return;
    current = r || {};
    var isNew = !current.id;
    $('rv-welcome').hidden = true;
    $('rv-editor').hidden = false;
    $('rv-editor-title').textContent = isNew ? 'Add a review' : 'Review from ' + current.name;
    $('rv-source').textContent = isNew ? '' : current.source === 'customer' ? 'Sent through the website' : 'Added by you';
    form.elements.name.value = current.name || '';
    form.elements.rating.value = String(current.rating || 5);
    form.elements.vehicle.value = current.vehicle || '';
    form.elements.service.value = current.service || '';
    $('r-product').value = current.product || '';
    $('r-verified').hidden = !current.verified;
    form.elements.date.value = current.date || new Date().toISOString().slice(0, 10);
    form.elements.status.value = current.status || 'published';
    form.elements.text.value = current.text || '';
    clearSpell();
    $('r-featured').checked = Boolean(current.featured);
    $('r-private').hidden = !current.email;
    $('r-email').textContent = current.email || '';
    $('rv-publish').hidden = current.status !== 'pending';
    $('rv-delete').hidden = isNew;
    resetDelete();
    photos = (current.photos || []).slice();
    renderPhotos();
    say('', true);
    dirty = false;
    renderList();
    if (window.innerWidth < 860) $('rv-editor').scrollIntoView({ behavior: 'smooth' });
  }

  function renderPhotos() {
    var grid = $('rv-photo-grid');
    grid.textContent = '';
    photos.forEach(function (p, i) {
      var li = el('li', 'photo');
      var img = el('img');
      img.src = p.thumbUrl;
      img.alt = 'Photo ' + (i + 1);
      li.appendChild(img);
      var tools = el('div', 'photo-tools');
      var remove = el('button', 'icon-btn remove', '✕');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove photo');
      remove.addEventListener('click', function () {
        photos.splice(i, 1);
        changed();
        renderPhotos();
      });
      tools.appendChild(remove);
      li.appendChild(tools);
      grid.appendChild(li);
    });
    var saved = Boolean(current && current.id);
    $('rv-drop').classList.toggle('disabled', !saved);
    $('r-photos').disabled = !saved;
    $('rv-drop-text').innerHTML = saved ? '<strong>Add photos</strong>: click or drag them here' : 'Save the review first, then add photos.';
  }

  function changed() {
    dirty = true;
    say('Unsaved changes', true);
  }
  form.addEventListener('input', function (e) {
    if (e.target.id !== 'r-photos') changed();
  });

  function save(statusOverride) {
    var body = {
      name: form.elements.name.value,
      rating: form.elements.rating.value,
      vehicle: form.elements.vehicle.value,
      service: form.elements.service.value,
      date: form.elements.date.value,
      status: statusOverride || form.elements.status.value,
      text: form.elements.text.value,
      featured: $('r-featured').checked,
      product: $('r-product').value,
    };
    var isNew = !current.id;
    if (!isNew) {
      body.photos = photos.map(function (p) {
        return p.file;
      });
    }
    say('Saving...', true);
    return api(isNew ? 'POST' : 'PUT', isNew ? '/api/admin/reviews' : '/api/admin/reviews/' + current.id, body)
      .then(function (data) {
        if (isNew) reviews.unshift(data.review);
        else reviews[reviews.indexOf(current)] = data.review;
        dirty = false;
        edit(data.review);
        say(data.review.status === 'published' ? 'Saved. It shows on the site within about a minute.' : 'Saved. Not shown on the site.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    save();
  });
  $('rv-publish').addEventListener('click', function () {
    save('published');
  });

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
    say('Uploading...', true);
    api('POST', '/api/admin/reviews/' + current.id + '/photos', data, true)
      .then(function (res) {
        reviews[reviews.indexOf(current)] = res.review;
        edit(res.review);
        say('Photos added.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      })
      .finally(function () {
        $('r-photos').value = '';
      });
  }
  $('r-photos').addEventListener('change', function () {
    upload(this.files);
  });
  var drop = $('rv-drop');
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

  var deleteTimer;
  function resetDelete() {
    clearTimeout(deleteTimer);
    $('rv-delete').classList.remove('confirm');
    $('rv-delete').textContent = 'Delete review';
  }
  $('rv-delete').addEventListener('click', function () {
    var btn = this;
    if (!btn.classList.contains('confirm')) {
      btn.classList.add('confirm');
      btn.textContent = 'Click again to delete for good';
      deleteTimer = setTimeout(resetDelete, 4000);
      return;
    }
    resetDelete();
    api('DELETE', '/api/admin/reviews/' + current.id)
      .then(function () {
        reviews.splice(reviews.indexOf(current), 1);
        current = null;
        dirty = false;
        $('rv-editor').hidden = true;
        $('rv-welcome').hidden = false;
        renderList();
      })
      .catch(function (err) {
        say(err.message, false);
      });
  });

  $('new-review').addEventListener('click', function () {
    edit(null);
  });
  window.addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  api('GET', '/api/admin/reviews')
    .then(function (data) {
      reviews = data.reviews;
      renderList();
    })
    .catch(function (e) {
      say(e.message, false);
    });
})();
