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
      document.querySelectorAll('.gallery-thumbs a').forEach(function (l) {
        l.removeAttribute('aria-current');
      });
      link.setAttribute('aria-current', 'true');
    });
  });

  // Item page: Buy now (shipping & tax quote, then PayPal / Venmo)
  var co = document.getElementById('checkout');
  if (co) {
    var quote = null;
    var chosen = null;
    var sdk = null;
    var status = document.getElementById('c-status');
    var money = function (cents) {
      return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };
    var say = function (msg, ok) {
      status.textContent = msg;
      status.className = 'form-status ' + (ok ? 'ok' : 'err');
    };
    var post = function (url, body) {
      return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(function (res) {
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

    // Any change to the address or quantity means a new quote is needed.
    co.addEventListener('input', function (e) {
      if (e.target.name === 'ship' || !quote) return;
      quote = null;
      document.getElementById('c-options').hidden = true;
      document.getElementById('c-quote').hidden = false;
      say('Address changed. Get shipping & tax again.', true);
    });

    function summary() {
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
        var tr = document.createElement('tr');
        if (i === rows.length - 1) tr.className = 'total';
        var a = document.createElement('td');
        a.textContent = r[0];
        var b = document.createElement('td');
        b.textContent = r[1];
        tr.appendChild(a);
        tr.appendChild(b);
        body.appendChild(tr);
      });
    }

    function renderRates() {
      var box = document.getElementById('c-rates');
      box.textContent = '';
      quote.options.forEach(function (o, i) {
        var label = document.createElement('label');
        label.className = 'ship-option';
        var input = document.createElement('input');
        input.type = 'radio';
        input.name = 'ship';
        input.value = o.id;
        input.checked = i === 0;
        input.addEventListener('change', function () {
          chosen = o.id;
          summary();
        });
        var text = document.createElement('span');
        text.textContent = o.label + (o.days ? ' (' + o.days + ' day' + (o.days > 1 ? 's' : '') + ')' : '');
        var price = document.createElement('strong');
        price.textContent = money(o.shippingCents);
        label.appendChild(input);
        label.appendChild(text);
        label.appendChild(price);
        box.appendChild(label);
      });
      chosen = quote.options[0].id;
      summary();
    }

    function loadPayPal() {
      if (!sdk) {
        sdk = new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src =
            'https://www.paypal.com/sdk/js?client-id=' +
            encodeURIComponent(co.getAttribute('data-client-id')) +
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
    }

    function showButtons() {
      var box = document.getElementById('c-paypal');
      box.textContent = '';
      return loadPayPal().then(function (paypal) {
        return paypal
          .Buttons({
            style: { shape: 'pill', label: 'pay', height: 45 },
            createOrder: function () {
              say('', true);
              return post('/api/shop/paypal/order', { quote: quote.quote, option: chosen }).then(function (d) {
                return d.id;
              });
            },
            onApprove: function (data, actions) {
              say('Confirming your payment...', true);
              return post('/api/shop/paypal/capture', { id: data.orderID })
                .then(function (d) {
                  var done = document.getElementById('c-done');
                  done.textContent = '';
                  var h = document.createElement('h2');
                  h.textContent = 'Thank you! Order #' + d.number + ' is confirmed.';
                  var p = document.createElement('p');
                  p.textContent = "A receipt is on its way to your email, and you'll get tracking once it ships.";
                  done.appendChild(h);
                  done.appendChild(p);
                  Array.prototype.forEach.call(co.children, function (c) {
                    if (c !== done) c.hidden = true;
                  });
                  done.hidden = false;
                  co.scrollIntoView({ block: 'center' });
                })
                .catch(function (err) {
                  if (err.retry) return actions.restart();
                  say(err.message, false);
                });
            },
            onError: function () {
              say('The payment window had a problem. You have not been charged; please try again.', false);
            },
          })
          .render(box);
      });
    }

    co.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!co.reportValidity()) return;
      var f = co.elements;
      var btn = document.getElementById('c-quote');
      btn.disabled = true;
      say('Getting shipping rates...', true);
      post('/api/shop/quote', {
        product: co.getAttribute('data-product'),
        quantity: f.quantity.value,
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
          say('', true);
          return showButtons();
        })
        .catch(function (err) {
          say(err.message, false);
        })
        .finally(function () {
          btn.disabled = false;
        });
    });
  }

  // After a review is sent, say it shows once approved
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
