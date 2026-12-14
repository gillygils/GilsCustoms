// Builds tab: write-ups of finished builds for the /builds gallery.
(function () {
  'use strict';

  var api = window.gcAdmin.api;
  var el = window.gcAdmin.el;
  var $ = function (id) {
    return document.getElementById(id);
  };
  var form = $('b-form');
  var builds = [];
  var current = null;
  var photos = [];
  var dirty = false;
  var loaded = false;

  function say(msg, ok) {
    $('b-status-msg').textContent = msg;
    $('b-status-msg').className = 'form-status ' + (ok ? 'ok' : 'err');
  }

  function renderList() {
    var list = $('b-list');
    list.textContent = '';
    $('b-empty').hidden = builds.length > 0;
    builds.forEach(function (b) {
      var li = el('li', 'p-item' + (current && current.id === b.id ? ' is-current' : ''));
      var open = el('button', 'p-open');
      open.type = 'button';
      var thumb = el('img', 'p-thumb');
      thumb.alt = '';
      if (b.images[0]) thumb.src = b.images[0].thumbUrl;
      var text = el('span', 'p-text');
      text.appendChild(el('span', 'p-name', b.title));
      var meta = el('span', 'p-meta', b.vehicle || '');
      meta.appendChild(el('span', 'pill ' + (b.status === 'published' ? 'active' : 'hidden'), b.status === 'published' ? 'Published' : 'Draft'));
      text.appendChild(meta);
      open.appendChild(thumb);
      open.appendChild(text);
      open.addEventListener('click', function () {
        edit(b);
      });
      li.appendChild(open);
      list.appendChild(li);
    });
  }

  function edit(b) {
    if (dirty && !confirm('You have unsaved changes. Leave them?')) return;
    current = b || {};
    var isNew = !current.id;
    $('b-welcome').hidden = true;
    $('b-editor').hidden = false;
    $('b-head').textContent = isNew ? 'New build' : current.title;
    var f = form.elements;
    f.title.value = current.title || '';
    f.vehicle.value = current.vehicle || '';
    f.service.value = current.service || '';
    f.date.value = current.date || new Date().toISOString().slice(0, 10);
    f.status.value = current.status || 'draft';
    f.summary.value = current.summary || '';
    f.story.value = current.story || '';
    f.video.value = current.video || '';
    photos = (current.images || []).slice();
    renderPhotos();
    $('b-view').hidden = isNew;
    if (!isNew) {
      $('b-view').href = current.url;
      $('b-view').innerHTML = current.status === 'published' ? 'View page &#8599;' : 'Preview draft &#8599;';
    }
    $('b-delete').hidden = isNew;
    resetDelete();
    dirty = false;
    say('', true);
    renderList();
    if (window.innerWidth < 860) $('b-editor').scrollIntoView({ behavior: 'smooth' });
    f.title.focus({ preventScroll: true });
  }

  function renderPhotos() {
    var grid = $('b-photo-grid');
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
      ].forEach(function (t) {
        var btn = el('button', 'icon-btn' + (t[0] === '✕' ? ' remove' : ''), t[0]);
        btn.type = 'button';
        btn.setAttribute('aria-label', t[1]);
        btn.disabled = t[2];
        btn.addEventListener('click', t[3]);
        tools.appendChild(btn);
      });
      li.appendChild(tools);
      // Who took it, for photos customers send in.
      var credit = el('input', 'photo-credit-input');
      credit.placeholder = 'Credit';
      credit.maxLength = 80;
      credit.value = img.credit || '';
      credit.title = 'e.g. Jordan S. or @jordan_gti (an @handle links to their Instagram)';
      credit.setAttribute('aria-label', 'Photo ' + (i + 1) + ' credit');
      credit.addEventListener('input', function () {
        img.credit = credit.value;
      });
      li.appendChild(credit);
      grid.appendChild(li);
    });
    var saved = Boolean(current && current.id);
    $('b-drop').classList.toggle('disabled', !saved);
    $('b-photos').disabled = !saved;
    $('b-drop-text').innerHTML = saved ? '<strong>Add photos</strong>: click or drag them here' : 'Save the build first, then add photos.';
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
    if (e.target.id !== 'b-photos') changed();
  });

  function replace(b) {
    var i = builds.findIndex(function (x) {
      return x.id === b.id;
    });
    if (i >= 0) builds[i] = b;
    else builds.unshift(b);
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = form.elements;
    var body = {
      title: f.title.value,
      vehicle: f.vehicle.value,
      service: f.service.value,
      date: f.date.value,
      status: f.status.value,
      summary: f.summary.value,
      story: f.story.value,
      video: f.video.value,
    };
    var isNew = !current.id;
    if (!isNew) {
      body.images = photos.map(function (p) {
        return p.file;
      });
      body.credits = {};
      photos.forEach(function (p) {
        body.credits[p.file] = p.credit || '';
      });
    }
    $('b-save').disabled = true;
    say('Saving...', true);
    api(isNew ? 'POST' : 'PUT', isNew ? '/api/admin/builds' : '/api/admin/builds/' + current.id, body)
      .then(function (d) {
        replace(d.build);
        dirty = false;
        edit(d.build);
        say(isNew ? 'Saved. Now add some photos.' : 'Saved.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      })
      .finally(function () {
        $('b-save').disabled = false;
      });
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
    say('Uploading ' + files.length + ' photo' + (files.length > 1 ? 's' : '') + '...', true);
    api('POST', '/api/admin/builds/' + current.id + '/images', data, true)
      .then(function (d) {
        replace(d.build);
        edit(d.build);
        say('Photos added.', true);
      })
      .catch(function (err) {
        say(err.message, false);
      })
      .finally(function () {
        $('b-photos').value = '';
      });
  }
  $('b-photos').addEventListener('change', function () {
    upload(this.files);
  });
  var drop = $('b-drop');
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

  var del = $('b-delete');
  function resetDelete() {
    del.textContent = 'Delete build';
    del.classList.remove('confirm');
  }
  del.addEventListener('click', function () {
    if (!del.classList.contains('confirm')) {
      del.textContent = 'Click again to delete';
      del.classList.add('confirm');
      return;
    }
    api('DELETE', '/api/admin/builds/' + current.id)
      .then(function () {
        builds = builds.filter(function (b) {
          return b.id !== current.id;
        });
        current = null;
        dirty = false;
        $('b-editor').hidden = true;
        $('b-welcome').hidden = false;
        renderList();
      })
      .catch(function (err) {
        say(err.message, false);
      });
  });

  $('b-new').addEventListener('click', function () {
    edit({});
  });

  window.addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  function load() {
    loaded = true;
    api('GET', '/api/admin/builds')
      .then(function (d) {
        builds = d.builds;
        renderList();
      })
      .catch(function (e) {
        loaded = false;
        say(e.message, false);
      });
  }
  document.addEventListener('admin:tab', function (e) {
    if (e.detail === 'builds' && !loaded) load();
  });
  if (location.hash === '#builds') load();
})();
