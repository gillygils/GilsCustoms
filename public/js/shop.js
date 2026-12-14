(function () {
  'use strict';

  // /shop: category filter chips
  var chips = document.querySelectorAll('.shop-filters .chip');
  chips.forEach(function (chip) {
    chip.addEventListener('click', function () {
      var want = chip.getAttribute('data-filter');
      chips.forEach(function (c) {
        c.classList.toggle('is-on', c === chip);
      });
      document.querySelectorAll('.product-card').forEach(function (card) {
        card.hidden = Boolean(want) && card.getAttribute('data-category') !== want;
      });
    });
  });

  // Item page: clicking a thumbnail swaps the big photo
  var main = document.getElementById('gallery-main');
  document.querySelectorAll('.gallery-thumbs a').forEach(function (link) {
    link.addEventListener('click', function (e) {
      if (!main) return;
      e.preventDefault();
      main.src = link.getAttribute('data-full');
      main.width = Number(link.getAttribute('data-w'));
      main.height = Number(link.getAttribute('data-h'));
      // Build photos can carry a credit (already escaped on the server).
      var credit = document.getElementById('gallery-credit');
      if (credit) {
        credit.innerHTML = link.getAttribute('data-credit') || '';
        credit.hidden = !credit.innerHTML;
      }
      document.querySelectorAll('.gallery-thumbs a').forEach(function (l) {
        l.removeAttribute('aria-current');
      });
      link.setAttribute('aria-current', 'true');
    });
  });

  // ---- Cart, checkout and account ----------------------------------------

  var money = function (cents) {
    return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  var say = function (node, msg, ok) {
    node.textContent = msg;
    node.className = 'form-status ' + (ok ? 'ok' : 'err');
  };
  var api = function (method, url, body) {
    var opts = { method: method, credentials: 'same-origin', headers: {} };
    if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(url, opts).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) {
          var err = new Error(data.message || 'Something went wrong. Please try again.');
          err.retry = data.retry;
          throw err;
        }
        return data;
      });
    });
  };
  var el = function (tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  var cart = {
    get: function () {
      try {
        var c = JSON.parse(localStorage.getItem('gc-cart') || '[]');
        return Array.isArray(c) ? c : [];
      } catch (e) {
        return [];
      }
    },
    set: function (items) {
      try {
        localStorage.setItem('gc-cart', JSON.stringify(items));
      } catch (e) {}
      if (window.gcUpdateCart) window.gcUpdateCart();
    },
    add: function (product, variant, qty, max) {
      var items = cart.get();
      var line = items.filter(function (i) {
        return i.product === product && (i.variant || '') === variant;
      })[0];
      if (line) line.quantity = Math.min(max, line.quantity + qty);
      else items.push({ product: product, variant: variant, quantity: Math.min(max, qty) });
      cart.set(items);
    },
  };
  function fillStates(select, states) {
    Object.keys(states).forEach(function (code) {
      var opt = el('option', null, states[code]);
      opt.value = code;
      select.appendChild(opt);
    });
  }

  // Item page: option picker (Board only / Board + controller ...)
  var picker = document.getElementById('variant-picker');
  var chosenOption = function () {
    return picker ? picker.querySelector('input[name="variant"]:checked') : null;
  };
  var syncOption = function () {
    var o = chosenOption();
    if (!o) return;
    var max = o.getAttribute('data-max');
    var stock = parseInt(o.getAttribute('data-stock'), 10);
    var price = document.getElementById('unit-price');
    if (price) price.textContent = o.getAttribute('data-price');
    var note = document.getElementById('stock-note');
    if (note) {
      note.hidden = !(stock > 0 && stock <= 3);
      note.textContent = 'Only ' + stock + ' left';
    }
    var bv = document.getElementById('buy-variant');
    if (bv) bv.value = o.value;
    var bn = document.getElementById('buy-option-name');
    if (bn) bn.textContent = o.parentNode.querySelector('.v-name').textContent;
    ['b-qty'].forEach(function (id) {
      var q = document.getElementById(id);
      if (q) q.max = max;
    });
    var form = document.getElementById('add-to-cart');
    if (form) {
      form.setAttribute('data-max', max);
      form.elements.quantity.max = max;
      if (parseInt(form.elements.quantity.value, 10) > parseInt(max, 10)) form.elements.quantity.value = max;
      var online = o.getAttribute('data-online') === '1';
      form.querySelectorAll('button').forEach(function (b) {
        b.disabled = !online;
      });
      form.querySelector('.v-offline').hidden = online;
      form.querySelector('.form-status').textContent = '';
    }
  };
  if (picker) {
    picker.addEventListener('change', syncOption);
    syncOption();
  }

  // Item page: Add to cart / Buy now
  var atc = document.getElementById('add-to-cart');
  if (atc && atc.hasAttribute('data-test-mode')) {
    // Test mode: the server only says checkout is on if you're logged in to the editor.
    api('POST', '/api/shop/cart', { items: [] })
      .then(function (d) {
        if (!d.checkout) return;
        document.querySelectorAll('[data-test-mode]').forEach(function (n) {
          n.hidden = false;
        });
      })
      .catch(function () {});
  }
  if (atc) {
    var max = parseInt(atc.getAttribute('data-max'), 10) || 1;
    atc.addEventListener('submit', function (e) {
      e.preventDefault();
      max = parseInt(atc.getAttribute('data-max'), 10) || 1;
      var qty = Math.max(1, Math.min(max, parseInt(atc.elements.quantity.value, 10) || 1));
      var o = chosenOption();
      cart.add(atc.getAttribute('data-product'), o ? o.value : '', qty, max);
      if (e.submitter && e.submitter.value === 'buy') {
        location.href = '/cart';
        return;
      }
      var status = atc.querySelector('.form-status');
      status.textContent = '';
      status.className = 'form-status ok';
      status.appendChild(document.createTextNode('Added to your cart. '));
      var link = el('a', null, 'View cart & check out');
      link.href = '/cart';
      status.appendChild(link);
    });
  }

  // Cart page
  var cartPage = document.getElementById('cart-page');
  if (cartPage) {
    var co = document.getElementById('checkout');
    var quote = null;
    var chosen = null;
    var sdk = null;
    var clientId = '';
    var lines = [];
    var status = document.getElementById('c-status');
    var problem = document.getElementById('cart-problem');

    var resetQuote = function () {
      if (!quote) return;
      quote = null;
      document.getElementById('c-options').hidden = true;
      document.getElementById('c-quote').hidden = false;
      say(status, 'Your cart or address changed. Get shipping & tax again.', true);
    };

    var renderCart = function () {
      var items = cart.get();
      var box = document.getElementById('cart-lines');
      box.textContent = '';
      var subtotal = 0;
      var blocked = false;
      items.forEach(function (item, idx) {
        var info = lines.filter(function (l) {
          return l.product === item.product && (l.variant || '') === (item.variant || '');
        })[0];
        if (!info) return;
        var li = el('li', 'cart-line');
        if (info.gone) {
          li.appendChild(el('span', 'cart-name', 'An item that is no longer in the shop'));
          blocked = true;
        } else {
          var thumb = el('a', 'cart-thumb');
          thumb.href = info.url;
          if (info.thumb) {
            var img = el('img');
            img.src = info.thumb;
            img.alt = '';
            img.width = 72;
            img.height = 72;
            thumb.appendChild(img);
          }
          li.appendChild(thumb);
          var name = el('div', 'cart-name');
          var a = el('a', null, info.name);
          a.href = info.url;
          name.appendChild(a);
          if (info.option) name.appendChild(el('span', 'cart-option', info.option));
          name.appendChild(el('span', 'muted', money(info.priceCents) + ' each'));
          if (!info.available) {
            name.appendChild(el('span', 'cart-warn', info.soldOut ? 'Sold out' : 'Not available online: use Request to buy on its page'));
            blocked = true;
          }
          li.appendChild(name);
          var qty = el('input', 'cart-qty');
          qty.type = 'number';
          qty.min = '1';
          qty.max = String(Math.max(1, info.maxQty));
          qty.value = String(Math.min(item.quantity, info.maxQty || item.quantity));
          qty.setAttribute('aria-label', 'Quantity of ' + info.name);
          qty.addEventListener('change', function () {
            var all = cart.get();
            all[idx].quantity = Math.max(1, Math.min(info.maxQty || 1, parseInt(qty.value, 10) || 1));
            cart.set(all);
            resetQuote();
            renderCart();
          });
          li.appendChild(qty);
          var lineTotal = info.priceCents * Math.min(item.quantity, info.maxQty || item.quantity);
          if (info.available) subtotal += lineTotal;
          li.appendChild(el('strong', 'cart-price', money(lineTotal)));
        }
        var rm = el('button', 'link-btn', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', function () {
          var all = cart.get();
          all.splice(idx, 1);
          cart.set(all);
          resetQuote();
          renderCart();
        });
        li.appendChild(rm);
        box.appendChild(li);
      });
      var empty = !cart.get().length;
      document.getElementById('cart-root').hidden = empty;
      document.getElementById('cart-empty').hidden = !empty;
      document.getElementById('cart-subtotal').textContent = 'Subtotal: ' + money(subtotal);
      say(problem, blocked ? 'Remove the items marked above to check out.' : '', !blocked);
      co.hidden = empty || blocked || !clientId;
      document.getElementById('cart-offline').hidden = empty || Boolean(clientId);
    };

    var cartBody = function () {
      return cart.get().map(function (i) {
        return { product: i.product, variant: i.variant || '', quantity: i.quantity };
      });
    };

    api('POST', '/api/shop/cart', { items: cartBody() })
      .then(function (data) {
        lines = data.lines;
        clientId = data.checkout ? data.checkout.clientId : '';
        // Fix quantities the shop can no longer cover.
        cart.set(
          cart.get().map(function (i) {
            var info = lines.filter(function (l) {
              return l.product === i.product && (l.variant || '') === (i.variant || '');
            })[0];
            if (info && !info.gone && info.maxQty) i.quantity = Math.min(i.quantity, info.maxQty);
            return i;
          })
        );
        fillStates(co.elements.state, data.states);
        if (data.checkout && data.checkout.sandbox) {
          var note = el('p', 'test-mode', 'Test mode (PayPal sandbox): pay with your sandbox buyer login. No real money moves, and customers can\u2019t see checkout until PayPal is set to Live.');
          co.insertBefore(note, co.firstChild);
        }
        var p = data.profile;
        if (p) {
          document.getElementById('c-signin-note').textContent = 'Signed in as ' + p.email + '. Your saved details are filled in.';
          co.elements.email.value = p.email;
          co.elements.name.value = p.name;
          co.elements.phone.value = p.phone;
          if (p.address) {
            ['street1', 'street2', 'city', 'state', 'zip'].forEach(function (k) {
              co.elements[k].value = p.address[k] || '';
            });
          }
        }
        document.getElementById('cart-loading').hidden = true;
        renderCart();
      })
      .catch(function (err) {
        document.getElementById('cart-loading').textContent = err.message;
      });

    co.addEventListener('input', function (e) {
      if (e.target.name !== 'ship') resetQuote();
    });

    var summary = function () {
      var o = quote.options.filter(function (x) {
        return x.id === chosen;
      })[0];
      var rows = [
        ['Subtotal', money(quote.subtotalCents)],
        ['Shipping', money(o.shippingCents)],
        ['Sales tax' + (quote.taxRate ? ' (' + quote.state + ', ' + quote.taxRate + '%)' : ''), money(o.taxCents)],
        ['Total', money(o.totalCents)],
      ];
      var body = document.getElementById('c-summary');
      body.textContent = '';
      rows.forEach(function (r, i) {
        var tr = el('tr', i === rows.length - 1 ? 'total' : null);
        tr.appendChild(el('td', null, r[0]));
        tr.appendChild(el('td', null, r[1]));
        body.appendChild(tr);
      });
    };

    var renderRates = function () {
      var box = document.getElementById('c-rates');
      box.textContent = '';
      quote.options.forEach(function (o, i) {
        var label = el('label', 'ship-option');
        var input = el('input');
        input.type = 'radio';
        input.name = 'ship';
        input.value = o.id;
        input.checked = i === 0;
        input.addEventListener('change', function () {
          chosen = o.id;
          summary();
        });
        label.appendChild(input);
        label.appendChild(el('span', null, o.label + (o.days ? ' (' + o.days + ' day' + (o.days > 1 ? 's' : '') + ')' : '')));
        label.appendChild(el('strong', null, money(o.shippingCents)));
        box.appendChild(label);
      });
      chosen = quote.options[0].id;
      summary();
    };

    var loadPayPal = function () {
      if (!sdk) {
        sdk = new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src =
            'https://www.paypal.com/sdk/js?client-id=' +
            encodeURIComponent(clientId) +
            '&currency=USD&intent=capture&components=buttons&enable-funding=venmo,paylater';
          s.onload = function () {
            resolve(window.paypal);
          };
          s.onerror = function () {
            sdk = null;
            reject(new Error("PayPal didn't load. Check your connection and try again."));
          };
          document.head.appendChild(s);
        });
      }
      return sdk;
    };

    var done = function (d) {
      cart.set([]);
      var o = d.order;
      var box = document.getElementById('c-done');
      box.textContent = '';
      box.appendChild(el('h2', null, 'Thank you! Order #' + d.number + ' is confirmed.'));
      box.appendChild(el('p', null, 'A receipt with these details is on its way to ' + d.email + ". You'll get tracking once it ships."));
      if (o) {
        var t = el('table', 'order-summary');
        var rows = o.items.map(function (i) {
          return [i.name + ' \u00d7 ' + i.qty, money(i.priceCents * i.qty)];
        });
        rows.push(['Shipping (' + o.shipping.label + ')', money(o.shipping.cents)]);
        rows.push(['Sales tax', money(o.taxCents)]);
        rows.push(['Total paid', money(o.totalCents)]);
        rows.forEach(function (r, i) {
          var tr = el('tr', i === rows.length - 1 ? 'total' : null);
          tr.appendChild(el('td', null, r[0]));
          tr.appendChild(el('td', null, r[1]));
          t.appendChild(tr);
        });
        box.appendChild(t);
        var to = o.to;
        box.appendChild(el('p', 'muted', 'Shipping to ' + [to.name, to.street1, to.street2, to.city + ', ' + to.state + ' ' + to.zip].filter(Boolean).join(', ')));
      }
      var p = el('p');
      var a = el('a', null, 'See your orders');
      a.href = '/account';
      p.appendChild(a);
      p.appendChild(document.createTextNode(' any time by signing in with ' + d.email + '.'));
      box.appendChild(p);
      ['cart-root', 'checkout', 'cart-empty'].forEach(function (id) {
        document.getElementById(id).hidden = true;
      });
      box.hidden = false;
      box.scrollIntoView({ block: 'center' });
    };

    var showButtons = function () {
      var box = document.getElementById('c-paypal');
      box.textContent = '';
      return loadPayPal().then(function (paypal) {
        return paypal
          .Buttons({
            style: { shape: 'pill', label: 'pay', height: 45 },
            createOrder: function () {
              say(status, '', true);
              return api('POST', '/api/shop/paypal/order', { quote: quote.quote, option: chosen }).then(function (d) {
                return d.id;
              });
            },
            onApprove: function (data, actions) {
              say(status, 'Confirming your payment...', true);
              return api('POST', '/api/shop/paypal/capture', { id: data.orderID })
                .then(function (d) {
                  done(d);
                })
                .catch(function (err) {
                  if (err.retry) return actions.restart();
                  say(status, err.message, false);
                });
            },
            onError: function (err) {
              say(status, (err && err.message) || 'The payment window had a problem. You have not been charged; please try again.', false);
            },
          })
          .render(box);
      });
    };

    co.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!co.reportValidity()) return;
      var f = co.elements;
      var btn = document.getElementById('c-quote');
      btn.disabled = true;
      say(status, 'Getting shipping rates...', true);
      api('POST', '/api/shop/quote', {
        items: cartBody(),
        name: f.name.value,
        email: f.email.value,
        phone: f.phone.value,
        street1: f.street1.value,
        street2: f.street2.value,
        city: f.city.value,
        state: f.state.value,
        zip: f.zip.value,
      })
        .then(function (q) {
          quote = q;
          renderRates();
          document.getElementById('c-options').hidden = false;
          btn.hidden = true;
          say(status, '', true);
          return showButtons();
        })
        .catch(function (err) {
          say(status, err.message, false);
        })
        .finally(function () {
          btn.disabled = false;
        });
    });
  }

  // Account page
  var acct = document.getElementById('acct-signin');
  if (acct) {
    var emailForm = document.getElementById('acct-email-form');
    var codeForm = document.getElementById('acct-code-form');
    var home = document.getElementById('acct-home');
    var profileForm = document.getElementById('acct-profile');
    var email = '';
    var next = new URLSearchParams(location.search).get('next');
    if (next !== '/cart') next = '';

    var renderOrders = function (orders) {
      var box = document.getElementById('acct-orders');
      box.textContent = '';
      document.getElementById('acct-no-orders').hidden = orders.length > 0;
      orders.forEach(function (o) {
        var card = el('article', 'form-card acct-order');
        var head = el('div', 'acct-order-head');
        var h = el('h3', null, 'Order #' + o.number);
        head.appendChild(h);
        head.appendChild(el('span', 'acct-status' + (o.shipped ? ' shipped' : ''), o.status));
        card.appendChild(head);
        card.appendChild(el('p', 'muted', new Date(o.createdAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })));
        var ul = el('ul', 'acct-items');
        o.items.forEach(function (i) {
          var li = el('li');
          var a = el('a', null, i.name);
          a.href = i.url;
          li.appendChild(a);
          li.appendChild(document.createTextNode(' × ' + i.qty));
          li.appendChild(el('span', null, money(i.priceCents * i.qty)));
          ul.appendChild(li);
        });
        card.appendChild(ul);
        var t = el('table', 'order-summary');
        [
          ['Shipping (' + o.shipping.label + ')', money(o.shipping.cents)],
          ['Sales tax', money(o.taxCents)],
          ['Total', money(o.totalCents)],
        ].forEach(function (r, i, all) {
          var tr = el('tr', i === all.length - 1 ? 'total' : null);
          tr.appendChild(el('td', null, r[0]));
          tr.appendChild(el('td', null, r[1]));
          t.appendChild(tr);
        });
        card.appendChild(t);
        var to = o.to;
        card.appendChild(el('p', 'muted', 'Ships to ' + [to.name, to.street1, to.street2, to.city + ', ' + to.state + ' ' + to.zip].filter(Boolean).join(', ')));
        var dl = el('p');
        var pdf = el('a', null, 'Download receipt (PDF)');
        pdf.href = '/api/account/orders/' + o.number + '/receipt.pdf';
        pdf.target = '_blank';
        pdf.rel = 'noopener';
        dl.appendChild(pdf);
        card.appendChild(dl);
        if (o.tracking) {
          var p = el('p');
          p.appendChild(document.createTextNode('Tracking: '));
          if (o.tracking.url) {
            var link = el('a', null, o.tracking.number);
            link.href = o.tracking.url;
            link.target = '_blank';
            link.rel = 'noopener';
            p.appendChild(link);
          } else {
            p.appendChild(document.createTextNode(o.tracking.number));
          }
          card.appendChild(p);
        }
        box.appendChild(card);
      });
    };

    var load = function () {
      return api('GET', '/api/account').then(function (data) {
        document.getElementById('acct-loading').hidden = true;
        acct.hidden = data.signedIn;
        home.hidden = !data.signedIn;
        if (!data.signedIn) return;
        var p = data.profile;
        document.getElementById('acct-who').textContent = 'Signed in as ' + p.email;
        renderOrders(data.orders);
        var f = profileForm.elements;
        f.name.value = p.name;
        f.phone.value = p.phone;
        var a = p.address || {};
        ['street1', 'street2', 'city', 'state', 'zip'].forEach(function (k) {
          f[k].value = a[k] || '';
        });
      });
    };

    // States list for the saved address.
    api('POST', '/api/shop/cart', { items: [] })
      .then(function (d) {
        fillStates(profileForm.elements.state, d.states);
      })
      .then(load)
      .catch(function (err) {
        document.getElementById('acct-loading').textContent = err.message;
      });

    emailForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var st = emailForm.querySelector('.form-status');
      if (!emailForm.reportValidity()) return;
      email = emailForm.elements.email.value.trim();
      var btn = emailForm.querySelector('button');
      btn.disabled = true;
      say(st, 'Sending...', true);
      api('POST', '/api/account/code', { email: email })
        .then(function () {
          say(st, '', true);
          emailForm.hidden = true;
          codeForm.hidden = false;
          document.getElementById('acct-code-note').textContent = 'I emailed a 6-digit code to ' + email + '. It works for 15 minutes (check spam if you don’t see it).';
          codeForm.elements.code.value = '';
          codeForm.elements.code.focus();
        })
        .catch(function (err) {
          say(st, err.message, false);
        })
        .finally(function () {
          btn.disabled = false;
        });
    });

    codeForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var st = codeForm.querySelector('.form-status');
      api('POST', '/api/account/verify', { email: email, code: codeForm.elements.code.value })
        .then(function () {
          if (next) {
            location.href = next;
            return;
          }
          say(st, '', true);
          return load();
        })
        .catch(function (err) {
          say(st, err.message, false);
        });
    });

    document.getElementById('acct-restart').addEventListener('click', function () {
      codeForm.hidden = true;
      emailForm.hidden = false;
      emailForm.elements.email.focus();
    });

    document.getElementById('acct-logout').addEventListener('click', function () {
      api('POST', '/api/account/logout', {}).then(function () {
        home.hidden = true;
        acct.hidden = false;
        emailForm.hidden = false;
        codeForm.hidden = true;
      });
    });

    profileForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var f = profileForm.elements;
      var st = profileForm.querySelector('.form-status');
      var body = { name: f.name.value, phone: f.phone.value };
      if (f.street1.value || f.city.value || f.zip.value) {
        body.address = { street1: f.street1.value, street2: f.street2.value, city: f.city.value, state: f.state.value, zip: f.zip.value };
      }
      api('PUT', '/api/account/profile', body)
        .then(function () {
          say(st, 'Saved.', true);
        })
        .catch(function (err) {
          say(st, err.message, false);
        });
    });
  }

  // After a review is sent, say it shows once approved
  // Item page: the spam check can't finish while "Write a review" is closed,
  // so start it fresh when it's opened.
  var writeReview = document.querySelector('.write-review');
  if (writeReview) {
    writeReview.addEventListener('toggle', function () {
      var box = writeReview.querySelector('.cf-turnstile');
      if (writeReview.open && box && box.dataset.widgetId && window.turnstile) window.turnstile.reset(box.dataset.widgetId);
    });
  }

  var reviewForm = document.getElementById('review-form');
  if (reviewForm) {
    reviewForm.addEventListener('contact:sent', function () {
      setTimeout(function () {
        reviewForm.innerHTML =
          "<h2>Thank you!</h2><p>Your review will show on this page once I've approved it, usually within a day or two.</p>";
      }, 0);
    });
  }

  // After a request is sent, swap the form for a short confirmation
  var buy = document.getElementById('buy-form');
  if (buy) {
    buy.addEventListener('contact:sent', function () {
      // Wait a tick so main.js finishes resetting the spam check first.
      setTimeout(function () {
        buy.innerHTML =
          '<h2>Request sent</h2><p>Thanks! I\'ll confirm availability and shipping, then send you a PayPal or Venmo request.</p>';
      }, 0);
    });
  }
})();
