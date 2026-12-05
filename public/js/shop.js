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
