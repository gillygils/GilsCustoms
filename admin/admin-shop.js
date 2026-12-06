// Orders and Settings tabs of the editor.
(function () {
  'use strict';

  var api = window.gcAdmin.api;
  var el = window.gcAdmin.el;
  var $ = function (id) {
    return document.getElementById(id);
  };
  var money = function (cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  var say = function (node, msg, ok) {
    node.textContent = msg;
    node.className = 'form-status ' + (ok ? 'ok' : 'err');
  };

  // ---- Orders -------------------------------------------------------------

  var statuses = {};
  var ordersLoaded = false;

  function line(parent, label, value) {
    var p = el('p', 'order-line');
    p.appendChild(el('span', 'muted', label + ' '));
    if (value instanceof Node) p.appendChild(value);
    else p.appendChild(document.createTextNode(value));
    parent.appendChild(p);
  }

  function link(href, text) {
    var a = el('a', null, text);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }

  function renderOrder(o) {
    var card = el('article', 'form-card order');
    var head = el('div', 'order-head');
    var items = o.items || [];
    var count = items.reduce(function (n, i) {
      return n + i.qty;
    }, 0);
    head.appendChild(el('h2', null, '#' + o.number + ' · ' + (items.length === 1 && count === 1 ? items[0].name : count + ' items')));
    head.appendChild(el('span', 'pill pill-' + o.status, statuses[o.status] || o.status));
    card.appendChild(head);

    var list = el('ul', 'order-items');
    items.forEach(function (i) {
      list.appendChild(el('li', null, i.qty + ' × ' + i.name + ' (' + money(i.priceCents * i.qty) + ')'));
    });
    card.appendChild(list);
    var when = new Date(o.createdAt);
    line(card, 'Ordered', when.toLocaleString());
    line(card, 'Total', money(o.totalCents) + ' (item ' + money(o.subtotalCents) + ', shipping ' + money(o.shipping.cents) + ', tax ' + money(o.taxCents) + ')');
    var t = o.to;
    line(card, 'Ship to', [t.name, t.street1, t.street2, t.city + ', ' + t.state + ' ' + t.zip].filter(Boolean).join(', '));
    var contact = el('span');
    contact.appendChild(link('mailto:' + o.buyer.email, o.buyer.email));
    if (o.buyer.phone) contact.appendChild(document.createTextNode(' · ' + o.buyer.phone));
    line(card, 'Buyer', contact);
    line(card, 'Shipping', o.shipping.label);
    line(card, 'Receipt', o.receipt && o.receipt.sentAt ? 'Emailed ' + new Date(o.receipt.sentAt).toLocaleString() : o.receipt && o.receipt.error ? 'NOT sent: ' + o.receipt.error : 'Not sent yet');
    line(card, 'PayPal', (o.paypal.payer ? o.paypal.payer + ' · ' : '') + 'capture ' + o.paypal.captureId);

    if (o.label && o.label.url) {
      var l = el('span');
      l.appendChild(link(o.label.url, 'Print label'));
      if (o.label.tracking) {
        l.appendChild(document.createTextNode(' · tracking '));
        l.appendChild(o.label.trackingUrl ? link(o.label.trackingUrl, o.label.tracking) : document.createTextNode(o.label.tracking));
      }
      line(card, 'Label', l);
    } else if (o.label && o.label.error) {
      line(card, 'Label problem', o.label.error);
    }

    var actions = el('div', 'form-actions');
    var sel = el('select');
    sel.setAttribute('aria-label', 'Order status');
    Object.keys(statuses).forEach(function (k) {
      var opt = el('option', null, statuses[k]);
      opt.value = k;
      opt.selected = k === o.status;
      sel.appendChild(opt);
    });
    var status = el('p', 'form-status');
    sel.addEventListener('change', function () {
      api('PUT', '/api/admin/orders/' + o.id, { status: sel.value })
        .then(function () {
          o.status = sel.value;
          loadOrders();
        })
        .catch(function (e) {
          sel.value = o.status;
          say(status, e.message, false);
        });
    });
    actions.appendChild(sel);
    if (!(o.label && o.label.url) && o.status !== 'pending' && o.status !== 'refunded') {
      var buy = el('button', 'btn btn-ghost btn-sm', 'Buy label');
      buy.type = 'button';
      buy.addEventListener('click', function () {
        buy.disabled = true;
        say(status, 'Buying label...', true);
        api('POST', '/api/admin/orders/' + o.id + '/label')
          .then(function () {
            loadOrders();
          })
          .catch(function (e) {
            buy.disabled = false;
            say(status, e.message, false);
          });
      });
      actions.appendChild(buy);
    }
    var resend = el('button', 'btn btn-ghost btn-sm', o.receipt && o.receipt.sentAt ? 'Resend receipt' : 'Send receipt');
    resend.type = 'button';
    resend.addEventListener('click', function () {
      resend.disabled = true;
      say(status, 'Sending...', true);
      api('POST', '/api/admin/orders/' + o.id + '/receipt')
        .then(function (d) {
          say(status, d.message, true);
          resend.textContent = 'Resend receipt';
        })
        .catch(function (e) {
          say(status, e.message, false);
        })
        .finally(function () {
          resend.disabled = false;
        });
    });
    actions.appendChild(resend);
    var pdf = link('/api/admin/orders/' + o.id + '/receipt.pdf', 'Receipt PDF');
    pdf.className = 'btn btn-ghost btn-sm';
    actions.appendChild(pdf);
    actions.appendChild(status);
    card.appendChild(actions);
    return card;
  }

  function loadOrders() {
    var box = $('orders-list');
    return api('GET', '/api/admin/orders')
      .then(function (data) {
        ordersLoaded = true;
        statuses = data.statuses;
        box.textContent = '';
        $('orders-empty').hidden = data.orders.length > 0;
        data.orders.forEach(function (o) {
          box.appendChild(renderOrder(o));
        });
        var todo = data.orders.filter(function (o) {
          return ['paid', 'label', 'label-failed', 'pending'].indexOf(o.status) >= 0;
        }).length;
        var count = $('order-count');
        count.hidden = !todo;
        count.textContent = todo;
        say($('orders-status'), '', true);
      })
      .catch(function (e) {
        say($('orders-status'), e.message, false);
      });
  }

  $('orders-refresh').addEventListener('click', loadOrders);

  // ---- Settings -----------------------------------------------------------

  var form = $('settings-form');
  var f = form.elements;
  var stateNames = {};
  var settingsLoaded = false;

  function stateSelect(value) {
    var sel = el('select');
    sel.appendChild(el('option', null, 'Choose'));
    sel.firstChild.value = '';
    Object.keys(stateNames).forEach(function (code) {
      var opt = el('option', null, stateNames[code]);
      opt.value = code;
      opt.selected = code === value;
      sel.appendChild(opt);
    });
    return sel;
  }

  function taxRow(code, t) {
    var tr = el('tr');
    var a = el('td');
    var sel = stateSelect(code);
    sel.className = 'tax-state';
    sel.setAttribute('aria-label', 'State');
    a.appendChild(sel);
    var b = el('td');
    var rate = el('input', 'tax-rate');
    rate.type = 'number';
    rate.min = '0';
    rate.max = '20';
    rate.step = '0.001';
    rate.inputMode = 'decimal';
    rate.value = t ? t.rate : '';
    rate.setAttribute('aria-label', 'Tax rate percent');
    b.appendChild(rate);
    var c = el('td');
    var ship = el('input', 'tax-ship');
    ship.type = 'checkbox';
    ship.checked = Boolean(t && t.shipping);
    ship.setAttribute('aria-label', 'Tax shipping too');
    c.appendChild(ship);
    var d = el('td');
    var rm = el('button', 'link-btn', 'Remove');
    rm.type = 'button';
    rm.addEventListener('click', function () {
      tr.remove();
    });
    d.appendChild(rm);
    [a, b, c, d].forEach(function (td) {
      tr.appendChild(td);
    });
    $('tax-rows').appendChild(tr);
  }

  function fill(s) {
    f.paypalMode.value = s.paypal.mode;
    f.paypalClientId.value = s.paypal.clientId;
    f.paypalSecret.value = '';
    $('s-pp-secret-hint').textContent = s.paypal.secretSaved ? 'Saved (ends ' + s.paypal.secretSaved + '). Leave empty to keep it.' : 'Not saved yet.';
    f.shippoKey.value = '';
    $('s-shippo-hint').textContent = s.shippo.keySaved
      ? 'Saved (ends ' + s.shippo.keySaved + ')' + (s.shippo.test ? ', test key: labels are fake.' : '.') + ' Leave empty to keep it.'
      : 'Not saved yet.';
    f.autoLabel.checked = s.autoLabel;
    var from = s.shipFrom;
    f.fromName.value = from.name;
    f.fromPhone.value = from.phone;
    f.fromStreet1.value = from.street1;
    f.fromStreet2.value = from.street2;
    f.fromCity.value = from.city;
    f.fromState.value = from.state;
    f.fromZip.value = from.zip;
    f.fromEmail.value = from.email;
    $('tax-rows').textContent = '';
    Object.keys(s.tax).forEach(function (code) {
      taxRow(code, s.tax[code]);
    });
    var ready = s.ready.paypal && s.ready.shippo;
    $('settings-ready').textContent = ready
      ? 'Buy now is on: items with a price, weight and box size can be bought online' + (s.paypal.mode === 'sandbox' ? ' (PayPal sandbox: test money only).' : '.')
      : 'Buy now is off until ' + [!s.ready.paypal && 'the PayPal keys', !s.ready.shippo && 'the Shippo key and ship-from address'].filter(Boolean).join(' and ') + ' are saved. Until then items show "Request to buy".';
  }

  function loadSettings() {
    return api('GET', '/api/admin/settings').then(function (data) {
      settingsLoaded = true;
      stateNames = data.states;
      var from = f.fromState;
      Object.keys(stateNames).forEach(function (code) {
        var opt = el('option', null, stateNames[code]);
        opt.value = code;
        from.appendChild(opt);
      });
      fill(data.settings);
    });
  }

  $('tax-add').addEventListener('click', function () {
    taxRow('', null);
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var tax = {};
    var problem = '';
    Array.prototype.forEach.call($('tax-rows').children, function (tr) {
      var code = tr.querySelector('.tax-state').value;
      var rate = tr.querySelector('.tax-rate').value;
      if (!code && !rate) return;
      if (!code) problem = 'Choose a state for each tax rate.';
      else if (tax[code]) problem = stateNames[code] + ' is listed twice.';
      else tax[code] = { rate: Number(rate), shipping: tr.querySelector('.tax-ship').checked };
    });
    var status = $('settings-status');
    if (problem) return say(status, problem, false);
    var body = {
      paypal: { clientId: f.paypalClientId.value, secret: f.paypalSecret.value, mode: f.paypalMode.value },
      shippo: { key: f.shippoKey.value },
      shipFrom: {
        name: f.fromName.value,
        phone: f.fromPhone.value,
        street1: f.fromStreet1.value,
        street2: f.fromStreet2.value,
        city: f.fromCity.value,
        state: f.fromState.value,
        zip: f.fromZip.value,
        email: f.fromEmail.value,
      },
      autoLabel: f.autoLabel.checked,
      tax: tax,
    };
    $('settings-save').disabled = true;
    say(status, 'Saving...', true);
    api('PUT', '/api/admin/settings', body)
      .then(function (data) {
        fill(data.settings);
        say(status, 'Saved.', true);
      })
      .catch(function (err) {
        say(status, err.message, false);
      })
      .finally(function () {
        $('settings-save').disabled = false;
      });
  });

  Array.prototype.forEach.call(form.querySelectorAll('[data-test]'), function (btn) {
    var which = btn.getAttribute('data-test');
    var status = form.querySelector('[data-test-status="' + which + '"]');
    btn.addEventListener('click', function () {
      btn.disabled = true;
      say(status, 'Checking...', true);
      api('POST', '/api/admin/settings/test/' + which)
        .then(function (data) {
          say(status, data.message, data.ok);
        })
        .catch(function (err) {
          say(status, err.message, false);
        })
        .finally(function () {
          btn.disabled = false;
        });
    });
  });

  // Load each tab the first time it's opened (orders also for the badge).
  function onTab(tab) {
    if (tab === 'orders') loadOrders();
    if (tab === 'settings' && !settingsLoaded) {
      loadSettings().catch(function (e) {
        say($('settings-status'), e.message, false);
      });
    }
  }
  document.addEventListener('admin:tab', function (e) {
    onTab(e.detail);
  });
  var first = location.hash.slice(1);
  onTab(first);
  if (first !== 'orders' && !ordersLoaded) loadOrders();
})();
