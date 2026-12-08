// Pages tab: menu on/off and who can open each page.
(function () {
  'use strict';

  var api = window.gcAdmin.api;
  var el = window.gcAdmin.el;
  var $ = function (id) {
    return document.getElementById(id);
  };
  var form = $('pages-form');
  var loaded = false;
  var access = {};

  function say(node, msg, ok) {
    node.textContent = msg;
    node.className = 'form-status ' + (ok ? 'ok' : 'err');
  }

  function render(d) {
    access = d.access;
    var body = $('pages-rows');
    body.textContent = '';
    d.pages.forEach(function (p) {
      var tr = el('tr');
      tr.setAttribute('data-key', p.key);
      var name = el('td');
      var a = el('a', null, p.label);
      a.href = p.path;
      a.target = '_blank';
      a.rel = 'noopener';
      name.appendChild(a);
      name.appendChild(el('span', 'muted small', ' ' + p.path));
      var menu = el('td');
      var box = el('input', 'pg-menu');
      box.type = 'checkbox';
      box.checked = p.menu;
      box.setAttribute('aria-label', 'Show ' + p.label + ' in the menu');
      menu.appendChild(box);
      var who = el('td');
      var sel = el('select', 'pg-access');
      sel.setAttribute('aria-label', 'Who can open ' + p.label);
      Object.keys(access).forEach(function (k) {
        var o = el('option', null, access[k]);
        o.value = k;
        o.selected = k === p.access;
        sel.appendChild(o);
      });
      sel.disabled = p.fixed;
      if (p.fixed) sel.title = 'The home page is always open.';
      who.appendChild(sel);
      var pw = el('td');
      var input = el('input', 'pg-password');
      input.type = 'password';
      input.autocomplete = 'new-password';
      input.placeholder = p.hasPassword ? 'Saved. Type to change' : 'Set a password';
      input.setAttribute('aria-label', 'Password for ' + p.label);
      pw.appendChild(input);
      var sync = function () {
        input.hidden = sel.value !== 'locked';
        box.disabled = sel.value === 'hidden';
        if (sel.value === 'hidden') box.checked = false;
      };
      sel.addEventListener('change', sync);
      sync();
      [name, menu, who, pw].forEach(function (td) {
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    form.elements.zoneId.value = d.cloudflare.zoneId || '';
    form.elements.token.value = '';
    $('cf-token-hint').textContent = d.cloudflare.tokenSaved ? 'Saved (ends ' + d.cloudflare.tokenSaved + '). Leave empty to keep it.' : 'Not saved yet.';
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var pages = {};
    Array.prototype.forEach.call($('pages-rows').children, function (tr) {
      pages[tr.getAttribute('data-key')] = {
        menu: tr.querySelector('.pg-menu').checked,
        access: tr.querySelector('.pg-access').value,
        password: tr.querySelector('.pg-password').value,
      };
    });
    var status = $('pages-status');
    $('pages-save').disabled = true;
    say(status, 'Saving...', true);
    api('PUT', '/api/admin/pages', { pages: pages, cloudflare: { zoneId: form.elements.zoneId.value, token: form.elements.token.value } })
      .then(function (d) {
        render(d);
        say(status, d.message, true);
      })
      .catch(function (err) {
        say(status, err.message, false);
      })
      .finally(function () {
        $('pages-save').disabled = false;
      });
  });

  $('cf-purge').addEventListener('click', function () {
    var status = $('cf-status');
    say(status, 'Clearing...', true);
    api('POST', '/api/admin/pages/purge')
      .then(function (d) {
        say(status, d.message, true);
      })
      .catch(function (err) {
        say(status, err.message, false);
      });
  });

  function load() {
    loaded = true;
    api('GET', '/api/admin/pages')
      .then(render)
      .catch(function (err) {
        loaded = false;
        say($('pages-status'), err.message, false);
      });
  }
  document.addEventListener('admin:tab', function (e) {
    if (e.detail === 'pages' && !loaded) load();
  });
  if (location.hash === '#pages') load();
})();
