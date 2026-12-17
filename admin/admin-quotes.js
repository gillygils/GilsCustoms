// Quotes tab: build quotes in sections and export them as PDFs.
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
  var say = function (msg, ok) {
    var s = $('q-status-msg');
    s.textContent = msg;
    s.className = 'form-status ' + (ok ? 'ok' : 'err');
  };

  var form = $('q-form');
  var quotes = [];
  var statuses = {};
  var defaults = {};
  var current = null;
  var dirty = false;
  var loaded = false;

  // ---- List ---------------------------------------------------------------

  // How many contact form requests are waiting, on the Quotes tab.
  function badge() {
    var n = quotes.filter(function (q) {
      return q.status === 'request';
    }).length;
    $('quote-count').hidden = !n;
    $('quote-count').textContent = n;
  }

  function renderList() {
    badge();
    var list = $('q-list');
    var term = $('q-search').value.trim().toLowerCase();
    list.textContent = '';
    $('q-empty').hidden = quotes.length > 0;
    quotes
      .filter(function (q) {
        return !term || [q.number, q.title, q.customer.name, q.customer.email].join(' ').toLowerCase().indexOf(term) >= 0;
      })
      .forEach(function (q) {
        var li = el('li', 'p-item' + (current && current.id === q.id ? ' is-current' : ''));
        var open = el('button', 'p-open');
        open.type = 'button';
        var text = el('span', 'p-text');
        text.appendChild(el('span', 'p-name', (q.customer.name || 'No name') + (q.title ? ' · ' + q.title : '')));
        var meta = el('span', 'p-meta', q.number + ' · ' + money(q.totals.grandCents));
        meta.appendChild(el('span', 'pill q-' + q.status, statuses[q.status] || q.status));
        text.appendChild(meta);
        open.appendChild(text);
        open.addEventListener('click', function () {
          edit(q);
        });
        li.appendChild(open);
        list.appendChild(li);
      });
  }
  $('q-search').addEventListener('input', renderList);

  // ---- Sections and items -------------------------------------------------

  function itemRow(item) {
    var row = el('div', 'q-item');
    var name = el('input', 'q-iname');
    name.placeholder = 'Item';
    name.maxLength = 150;
    name.value = item.name || '';
    name.setAttribute('aria-label', 'Item name');
    var note = el('input', 'q-inote');
    note.placeholder = 'Note (optional, small text under the item)';
    note.maxLength = 300;
    note.value = item.note || '';
    note.setAttribute('aria-label', 'Item note');
    var qty = el('input', 'q-iqty');
    qty.type = 'number';
    qty.min = '0';
    qty.step = 'any';
    qty.value = item.qty != null ? item.qty : 1;
    qty.setAttribute('aria-label', 'Quantity');
    var unit = el('input', 'q-iunit');
    unit.inputMode = 'decimal';
    unit.placeholder = '0.00';
    unit.value = item.unitCents != null ? (item.unitCents / 100).toFixed(2) : '';
    unit.setAttribute('aria-label', 'Unit price');
    var amount = el('span', 'q-iamount');
    var rm = el('button', 'icon-btn', '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', 'Remove item');
    rm.addEventListener('click', function () {
      row.remove();
      changed();
    });
    var main = el('div', 'q-imain');
    main.appendChild(name);
    main.appendChild(note);
    row.appendChild(main);
    row.appendChild(qty);
    row.appendChild(unit);
    row.appendChild(amount);
    row.appendChild(rm);
    return row;
  }

  // A discount line: label, optional note, and $ off / % off this section /
  // % off the whole quote.
  function discountRow(d) {
    var row = el('div', 'q-item q-discount');
    var name = el('input', 'q-iname');
    name.placeholder = 'Discount label (e.g. Build fee waived)';
    name.maxLength = 150;
    name.value = d.name || '';
    name.setAttribute('aria-label', 'Discount label');
    var note = el('input', 'q-inote');
    note.placeholder = 'Note (optional, e.g. normally $750)';
    note.maxLength = 300;
    note.value = d.note || '';
    note.setAttribute('aria-label', 'Discount note');
    var mode = el('select', 'q-dmode');
    mode.setAttribute('aria-label', 'Discount type');
    [
      ['amount', '$ off'],
      ['section', '% of section'],
      ['quote', '% of quote'],
    ].forEach(function (o) {
      var opt = el('option', null, o[1]);
      opt.value = o[0];
      opt.selected = (d.mode || 'amount') === o[0];
      mode.appendChild(opt);
    });
    var value = el('input', 'q-dvalue');
    value.inputMode = 'decimal';
    value.placeholder = '0';
    value.setAttribute('aria-label', 'Discount amount or percent');
    value.value = d.value == null ? '' : d.mode === 'amount' || !d.mode ? (d.value / 100).toFixed(2) : d.value;
    var amount = el('span', 'q-iamount');
    var rm = el('button', 'icon-btn', '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', 'Remove discount');
    rm.addEventListener('click', function () {
      row.remove();
      changed();
    });
    var main = el('div', 'q-imain');
    main.appendChild(name);
    main.appendChild(note);
    row.appendChild(main);
    row.appendChild(mode);
    row.appendChild(value);
    row.appendChild(amount);
    row.appendChild(rm);
    return row;
  }

  function sectionBox(s) {
    var box = el('fieldset', 'q-section');
    var head = el('div', 'q-shead');
    var name = el('input', 'q-sname');
    name.value = s.name || '';
    name.placeholder = 'Section name (e.g. Parts)';
    name.maxLength = 80;
    name.setAttribute('aria-label', 'Section name');
    var stage = el('select', 'q-sstage');
    stage.setAttribute('aria-label', 'When this section is paid');
    [
      ['parts', 'Paid before parts are ordered'],
      ['signing', 'Paid at signing'],
    ].forEach(function (o) {
      var opt = el('option', null, o[1]);
      opt.value = o[0];
      opt.selected = (s.stage || 'parts') === o[0];
      stage.appendChild(opt);
    });
    var up = el('button', 'icon-btn', '▲');
    up.type = 'button';
    up.setAttribute('aria-label', 'Move section up');
    up.addEventListener('click', function () {
      if (box.previousElementSibling) box.parentNode.insertBefore(box, box.previousElementSibling);
      changed();
    });
    var rm = el('button', 'icon-btn', '×');
    rm.type = 'button';
    rm.setAttribute('aria-label', 'Remove section');
    rm.addEventListener('click', function () {
      if (box.querySelector('.q-item') && !confirm('Remove the section "' + (name.value || 'untitled') + '" and its items?')) return;
      box.remove();
      changed();
    });
    head.appendChild(name);
    head.appendChild(stage);
    head.appendChild(up);
    head.appendChild(rm);
    box.appendChild(head);
    var cols = el('div', 'q-cols');
    ['Item', 'Qty', 'Unit price', 'Amount', ''].forEach(function (t) {
      cols.appendChild(el('span', null, t));
    });
    box.appendChild(cols);
    var items = el('div', 'q-items');
    (s.items || []).forEach(function (i) {
      items.appendChild(i.kind === 'discount' ? discountRow(i) : itemRow(i));
    });
    box.appendChild(items);
    var foot = el('div', 'q-sfoot');
    var add = el('button', 'link-btn', '+ Add item');
    add.type = 'button';
    add.addEventListener('click', function () {
      var r = itemRow({ qty: 1 });
      items.appendChild(r);
      r.querySelector('.q-iname').focus();
      changed();
    });
    foot.appendChild(add);
    var addOff = el('button', 'link-btn q-add-discount', '+ Add discount');
    addOff.type = 'button';
    addOff.addEventListener('click', function () {
      var r = discountRow({});
      items.appendChild(r);
      r.querySelector('.q-iname').focus();
      changed();
    });
    foot.appendChild(addOff);
    foot.appendChild(el('span', 'q-ssub'));
    box.appendChild(foot);
    return box;
  }

  $('q-add-section').addEventListener('click', function () {
    var box = sectionBox({ name: '', stage: 'parts', items: [{ qty: 1 }] });
    $('q-sections').appendChild(box);
    box.querySelector('.q-sname').focus();
    changed();
  });

  // ---- Reading the form ---------------------------------------------------

  function readSections() {
    return Array.prototype.map.call($('q-sections').children, function (box) {
      return {
        name: box.querySelector('.q-sname').value,
        stage: box.querySelector('.q-sstage').value,
        items: Array.prototype.map.call(box.querySelectorAll('.q-item'), function (r) {
          if (r.classList.contains('q-discount')) {
            return {
              kind: 'discount',
              name: r.querySelector('.q-iname').value,
              note: r.querySelector('.q-inote').value,
              mode: r.querySelector('.q-dmode').value,
              value: r.querySelector('.q-dvalue').value,
            };
          }
          return {
            name: r.querySelector('.q-iname').value,
            note: r.querySelector('.q-inote').value,
            qty: r.querySelector('.q-iqty').value,
            unit: r.querySelector('.q-iunit').value,
          };
        }),
      };
    });
  }

  function body() {
    var f = form.elements;
    return {
      status: $('q-status').value,
      customer: { name: f.cname.value, email: f.cemail.value, phone: f.cphone.value },
      leadTime: f.leadTime.value,
      title: f.title.value,
      description: f.description.value,
      date: f.date.value,
      validUntil: f.validUntil.value,
      sections: readSections(),
      outboundTbd: f.outboundTbd.checked,
      paymentNote: f.paymentNote.value,
      footnote: f.footnote.value,
      notes: f.notes.value,
      terms: f.terms.value,
    };
  }

  // Live totals while typing (the server works them out the same way).
  var signed = function (c) {
    return c < 0 ? '-' + money(-c) : money(c);
  };
  var num = function (v) {
    return Number(String(v).replace(/[$%,\s]/g, '')) || 0;
  };
  function totals() {
    var boxes = Array.prototype.slice.call($('q-sections').children);
    // Item totals per section first, so % discounts know what they're off.
    var bases = boxes.map(function (box) {
      var sub = 0;
      box.querySelectorAll('.q-item:not(.q-discount)').forEach(function (r) {
        var amount = Math.round(num(r.querySelector('.q-iqty').value) * Math.round(num(r.querySelector('.q-iunit').value) * 100));
        r.querySelector('.q-iamount').textContent = money(amount);
        sub += amount;
      });
      return sub;
    });
    var quoteBase = bases.reduce(function (a, b) {
      return a + b;
    }, 0);
    var signing = 0;
    var parts = 0;
    var saved = 0;
    boxes.forEach(function (box, n) {
      var sub = bases[n];
      box.querySelectorAll('.q-discount').forEach(function (r) {
        var mode = r.querySelector('.q-dmode').value;
        var v = num(r.querySelector('.q-dvalue').value);
        var off = mode === 'amount' ? Math.round(v * 100) : Math.round(((mode === 'quote' ? quoteBase : bases[n]) * v) / 100);
        r.querySelector('.q-iamount').textContent = signed(-off);
        sub -= off;
        saved += off;
      });
      box.querySelector('.q-ssub').textContent = 'Subtotal ' + signed(sub);
      if (box.querySelector('.q-sstage').value === 'signing') signing += sub;
      else parts += sub;
    });
    var t = $('q-totals');
    t.textContent = '';
    var rows = [
      ['Due at signing', signing],
      ['Due before parts are ordered', parts],
    ];
    if (saved) rows.push(['Discounts', -saved]);
    rows.push(['Grand total', signing + parts]);
    rows.forEach(function (r, i) {
      var p = el('p', i === rows.length - 1 ? 'q-grand' : r[0] === 'Discounts' ? 'q-saved' : null);
      p.appendChild(el('span', null, r[0]));
      p.appendChild(el('strong', null, signed(r[1])));
      t.appendChild(p);
    });
  }

  function changed() {
    dirty = true;
    totals();
  }
  form.addEventListener('input', changed);
  form.addEventListener('change', changed);

  // ---- Editing ------------------------------------------------------------

  function edit(q) {
    if (dirty && !confirm('You have unsaved changes to this quote. Leave without saving?')) return;
    current = q;
    var f = form.elements;
    $('q-welcome').hidden = true;
    $('q-editor').hidden = false;
    $('q-title-head').textContent = 'Quote ' + q.number;
    $('q-status').value = q.status;
    f.cname.value = q.customer.name;
    f.cemail.value = q.customer.email;
    f.cphone.value = q.customer.phone;
    f.leadTime.value = q.leadTime;
    f.title.value = q.title;
    f.description.value = q.description;
    f.date.value = q.date;
    f.validUntil.value = q.validUntil;
    f.outboundTbd.checked = q.outboundTbd;
    f.paymentNote.value = q.paymentNote;
    f.footnote.value = q.footnote;
    f.notes.value = q.notes || '';
    f.terms.value = q.terms;
    var box = $('q-sections');
    box.textContent = '';
    q.sections.forEach(function (s) {
      box.appendChild(sectionBox(s));
    });
    // Where it came from: the contact form request and its photos.
    var reqBox = $('q-request');
    reqBox.hidden = !q.request;
    $('q-request-photos').textContent = '';
    if (q.request) {
      $('q-request-text').textContent =
        'Started from a contact form request on ' +
        new Date(q.request.receivedAt).toLocaleString() +
        '. Their message is in the description and the details are in Private notes. Set the status to Draft once you start working on it.';
      q.request.photos.forEach(function (name) {
        var url = '/api/admin/quotes/' + q.id + '/photos/' + encodeURIComponent(name);
        var a = el('a');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.title = name;
        var img = el('img');
        img.src = url;
        img.alt = 'Customer photo';
        img.loading = 'lazy';
        a.appendChild(img);
        $('q-request-photos').appendChild(a);
      });
    }
    $('q-email').textContent = q.sentAt ? 'Email again' : 'Email to customer';
    resetDelete();
    totals();
    dirty = false;
    say(q.sentAt ? 'Emailed ' + new Date(q.sentAt).toLocaleString() + '.' : '', true);
    renderList();
    if (window.innerWidth < 860) $('q-editor').scrollIntoView({ behavior: 'smooth' });
  }

  function replace(q) {
    var i = quotes.findIndex(function (x) {
      return x.id === q.id;
    });
    if (i >= 0) quotes[i] = q;
    else quotes.unshift(q);
  }

  function save() {
    $('q-save').disabled = true;
    say('Saving...', true);
    return api('PUT', '/api/admin/quotes/' + current.id, body())
      .then(function (d) {
        replace(d.quote);
        current = d.quote;
        dirty = false;
        say('Saved.', true);
        renderList();
        return d.quote;
      })
      .catch(function (e) {
        say(e.message, false);
        throw e;
      })
      .finally(function () {
        $('q-save').disabled = false;
      });
  }
  // PDF / email always use what's on screen, so save first if needed.
  var saved = function () {
    return dirty ? save() : Promise.resolve(current);
  };

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    save().catch(function () {});
  });

  $('q-new').addEventListener('click', function () {
    if (dirty && !confirm('You have unsaved changes to this quote. Leave without saving?')) return;
    dirty = false;
    api('POST', '/api/admin/quotes', {})
      .then(function (d) {
        quotes.unshift(d.quote);
        edit(d.quote);
        form.elements.cname.focus();
      })
      .catch(function (e) {
        alert(e.message);
      });
  });

  $('q-pdf').addEventListener('click', function () {
    // Open the tab right away (pop-up blockers), then point it at the PDF.
    var win = window.open('about:blank', '_blank');
    saved()
      .then(function (q) {
        var url = '/api/admin/quotes/' + q.id + '/pdf?v=' + encodeURIComponent(q.updatedAt);
        if (win) win.location = url;
        else location.href = url + '&download=1';
      })
      .catch(function () {
        if (win) win.close();
      });
  });

  $('q-email').addEventListener('click', function () {
    var f = form.elements;
    if (!f.cemail.value.trim()) {
      say("Add the customer's email first.", false);
      f.cemail.focus();
      return;
    }
    var note = prompt('Send the quote PDF to ' + f.cemail.value.trim() + '.\n\nAdd a short personal note? (optional)', '');
    if (note === null) return;
    var btn = $('q-email');
    btn.disabled = true;
    saved()
      .then(function (q) {
        say('Sending...', true);
        return api('POST', '/api/admin/quotes/' + q.id + '/email', { message: note });
      })
      .then(function (d) {
        replace(d.quote);
        current = d.quote;
        $('q-status').value = d.quote.status;
        btn.textContent = 'Email again';
        say(d.message, true);
        renderList();
      })
      .catch(function (e) {
        say(e.message, false);
      })
      .finally(function () {
        btn.disabled = false;
      });
  });

  $('q-dup').addEventListener('click', function () {
    saved()
      .then(function (q) {
        return api('POST', '/api/admin/quotes/' + q.id + '/duplicate');
      })
      .then(function (d) {
        quotes.unshift(d.quote);
        dirty = false;
        edit(d.quote);
        say('Copied to ' + d.quote.number + '. Make your changes and save.', true);
      })
      .catch(function (e) {
        say(e.message, false);
      });
  });

  var del = $('q-delete');
  function resetDelete() {
    del.textContent = 'Delete';
    del.classList.remove('confirm');
  }
  del.addEventListener('click', function () {
    if (!del.classList.contains('confirm')) {
      del.textContent = 'Click again to delete';
      del.classList.add('confirm');
      return;
    }
    api('DELETE', '/api/admin/quotes/' + current.id)
      .then(function () {
        quotes = quotes.filter(function (q) {
          return q.id !== current.id;
        });
        current = null;
        dirty = false;
        $('q-editor').hidden = true;
        $('q-welcome').hidden = false;
        renderList();
      })
      .catch(function (e) {
        say(e.message, false);
      });
  });

  $('q-terms-reset').addEventListener('click', function () {
    if (!confirm("Replace this quote's terms with the default terms?")) return;
    form.elements.terms.value = defaults.terms;
    changed();
  });

  window.addEventListener('beforeunload', function (e) {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // ---- Load when the tab is first opened ------------------------------------

  function load() {
    loaded = true;
    api('GET', '/api/admin/quotes')
      .then(function (d) {
        quotes = d.quotes;
        statuses = d.statuses;
        defaults = d.defaults;
        var sel = $('q-status');
        Object.keys(statuses).forEach(function (k) {
          var opt = el('option', null, statuses[k]);
          opt.value = k;
          sel.appendChild(opt);
        });
        renderList();
      })
      .catch(function (e) {
        loaded = false;
        alert(e.message);
      });
  }
  document.addEventListener('admin:tab', function (e) {
    if (e.detail === 'quotes' && !loaded) load();
  });
  // Load right away so the New request count shows on the tab.
  load();
})();
