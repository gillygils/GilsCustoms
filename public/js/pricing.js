(function () {
  'use strict';

  // Service tiers. Keys match the <option value>s in the forms, the
  // data-tier attributes on /pricing and SERVICES in server.js.
  var TIERS = {
    'hl-retrofit': { name: 'Headlight retrofit', fee: 1250 },
    'hl-plus': { name: 'Headlight retrofit + halos or sequential', fee: 1350 },
    'hl-redesign': { name: 'Headlight redesign', fee: 3000 },
    'tl-retrofit': { name: 'Tail light retrofit (OEM+)', fee: 750 },
    'tl-redesign': { name: 'Tail light redesign', fee: 1250 },
    'fog-retrofit': { name: 'Fog light retrofit', fee: 500 },
    'fog-custom': { name: 'Fog light redesign', fee: 1000 },
    'full-redesign': { name: 'Full redesign: headlights + tail lights', fee: 4000 },
    offroad: { name: 'Off-road: ATV, UTV or dirt bike', fee: 550, flat: true },
    moto: { name: 'Motorcycle', fee: 550, flat: true },
    other: { name: 'Something else', fee: 0 },
    unsure: { name: 'Not sure yet', fee: 0 },
  };
  // What a visitor typed in step 1 is kept in this browser tab only
  // (sessionStorage), never in the URL, until they send it from /pricing.
  var STORE_KEY = 'gc-request';
  var FIELDS = ['name', 'email', 'phone', 'year', 'vehicle', 'service', 'heard', 'message', 'source'];

  function money(n) {
    return '$' + n.toLocaleString('en-US');
  }
  function load() {
    try {
      return JSON.parse(sessionStorage.getItem(STORE_KEY) || 'null');
    } catch (e) {
      return null;
    }
  }
  function save(data) {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(data));
      return true;
    } catch (e) {
      return false;
    }
  }
  function clear() {
    try {
      sessionStorage.removeItem(STORE_KEY);
    } catch (e) {}
  }
  // A quick, fixed-length scroll. The browser's own smooth scroll can take a
  // second or more on a long page. Tall cards line up under the header;
  // others are centered.
  function glideTo(el, instant) {
    var box = el.getBoundingClientRect();
    var header = document.querySelector('.site-header');
    var headerH = header ? header.offsetHeight : 0;
    var offset = box.height > window.innerHeight * 0.8 ? headerH + 16 : (window.innerHeight - box.height) / 2;
    var start = window.scrollY;
    var end = Math.max(0, start + box.top - offset);
    // 'instant' so the page-wide `scroll-behavior: smooth` doesn't animate each step.
    function jump(y) {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    }
    if (instant) {
      jump(end);
      return;
    }
    // Let the visitor take over if they start scrolling themselves.
    var stopped = false;
    function stop() {
      stopped = true;
    }
    ['wheel', 'touchstart', 'keydown'].forEach(function (type) {
      window.addEventListener(type, stop, { once: true, passive: true });
    });
    var t0 = null;
    var duration = 450;
    function step(now) {
      if (stopped) return;
      if (t0 === null) t0 = now;
      var t = Math.min(1, (now - t0) / duration);
      jump(start + (end - start) * (1 - Math.pow(1 - t, 3)));
      if (t < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function fill(form, data) {
    FIELDS.forEach(function (f) {
      var el = form.elements[f];
      if (el && data[f] != null && el.type !== 'hidden') el.value = data[f];
    });
  }

  // ---- Step 1: contact forms (home + contact page) ------------------------

  // A short price hint right under "What are you looking for?"
  document.querySelectorAll('[data-service-select]').forEach(function (select) {
    var hint = document.getElementById(select.getAttribute('aria-describedby'));
    function update() {
      var t = TIERS[select.value];
      if (!t) {
        hint.hidden = true;
        return;
      }
      hint.hidden = false;
      hint.innerHTML = t.fee
        ? '<strong>Build fee ' + (t.flat ? '' : 'from ') + money(t.fee) + ' \u2014 parts not included.</strong> Parts are billed at cost on top of the build fee, so your total will be higher. Housings not included.'
        : "<strong>Custom quote.</strong> You'll see every option and price on the next page.";
    }
    select.addEventListener('change', update);
    update();
  });

  // "Continue" saves the form in this tab, then shows /pricing.
  document.querySelectorAll('form[data-request-form]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!form.reportValidity()) return;
      var data = {};
      FIELDS.forEach(function (f) {
        var el = form.elements[f];
        if (el) data[f] = el.value;
      });
      if (!save(data)) {
        // Storage blocked (some private modes): fall back to the form there.
        location.href = '/pricing#send';
        return;
      }
      location.href = form.getAttribute('action');
    });

    // "Edit request" on /pricing comes back here with #edit.
    var saved = load();
    if (saved && location.hash === '#edit' && saved.source === form.elements.source.value) {
      fill(form, saved);
      form.querySelectorAll('[data-service-select]').forEach(function (s) {
        s.dispatchEvent(new Event('change'));
      });
      form.scrollIntoView();
    }
  });

  // ---- Step 2: /pricing ----------------------------------------------------

  var page = document.querySelector('[data-pricing-page]');
  if (!page) return;

  var request = load();
  var review = document.getElementById('review');
  var sendForm = document.getElementById('send-form');

  if (request) {
    var picked = TIERS[request.service];
    review.hidden = false;
    document.getElementById('review-name').textContent = request.name ? request.name.split(' ')[0] : 'there';
    document.getElementById('review-service').textContent = picked ? picked.name : 'Not sure yet';
    document.getElementById('review-vehicle').textContent = [request.year, request.vehicle].filter(Boolean).join(' ');
    document.getElementById('review-fee').innerHTML =
      picked && picked.fee
        ? 'Build fee ' + (picked.flat ? '' : 'from ') + '<strong>' + money(picked.fee) + '</strong>, parts not included (billed at cost on top)'
        : 'Custom quote: see the options below';
    document.getElementById('review-edit').href = request.source === 'Home page' ? '/#edit' : '/contact-us#edit';

    var card = picked && document.querySelector('[data-tier="' + request.service + '"]');
    if (card) {
      card.classList.add('is-picked');
      var badge = document.createElement('span');
      badge.className = 'tier-badge';
      badge.textContent = 'Your selection';
      card.querySelector('.tier-body').prepend(badge);

      // Glide down to the service they picked. Skipped when the URL already
      // points somewhere (#send).
      if (!location.hash) {
        var calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
        setTimeout(
          function () {
            glideTo(card, calm);
            card.classList.add('just-arrived');
          },
          calm ? 0 : 150
        );
      }
    }

    fill(sendForm, request);
    sendForm.elements.source.value = (request.source || 'Contact form') + ' via pricing';
    document.getElementById('send-intro').textContent =
      "Here's what you entered. Change anything you need, add photos, then send it over.";
  }

  // Keep the checkbox wording in step with the chosen service.
  var ackFee = document.getElementById('ack-fee');
  function updateAck() {
    var t = TIERS[sendForm.elements.service.value];
    ackFee.textContent = t && t.fee ? (t.flat ? 'has a ' : 'starts at a ') + money(t.fee) + ' build fee' : 'is quoted as a build fee';
  }
  sendForm.elements.service.addEventListener('change', updateAck);
  updateAck();

  // main.js sends the form; this swaps in the thank-you once it's through.
  sendForm.addEventListener('contact:sent', function () {
    clear();
    review.hidden = true;
    document.getElementById('send-panel').hidden = true;
    document.getElementById('sent-panel').hidden = false;
    document.getElementById('sent-panel').scrollIntoView({ block: 'center' });
  });

  document.getElementById('not-now').addEventListener('click', function () {
    clear();
    sendForm.reset();
    review.hidden = true;
    document.getElementById('send-panel').hidden = true;
    document.getElementById('cancel-panel').hidden = false;
    document.getElementById('cancel-panel').scrollIntoView({ block: 'center' });
  });
})();
