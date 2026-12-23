/* ===========================================================================
   app.js — the little scripting the pages use. They work without it, except
   that they don't refresh by themselves.
     • Downloads refreshes its list every 3 seconds.
     • While connecting to Floatplane, the page moves on once it's approved.
     • Browse: choosing another channel shows it straight away; "Tick all".
   "Are you sure?" questions come from dialog.js (forms with data-confirm).
   =========================================================================== */
(function () {
  'use strict';
  var app = document.querySelector('.cl-app');
  var list = document.getElementById('dl-list');
  var login = app ? app.getAttribute('data-login') : '';
  var connecting = login === 'waiting' || login === 'starting';

  // Don't swap the list under someone's finger, or while a question is open.
  var pressing = false;
  document.addEventListener('pointerdown', function () { pressing = true; });
  document.addEventListener('pointerup', function () { setTimeout(function () { pressing = false; }, 300); });
  document.addEventListener('pointercancel', function () { pressing = false; });

  if (list || connecting) {
    setInterval(function () {
      if (document.hidden || pressing || document.querySelector('.cl-dialog')) return;
      fetch('/list', { cache: 'no-store', credentials: 'same-origin', redirect: 'error' })
        .then(function (r) {
          var state = r.headers.get('X-Login');
          if (state && state !== login) { location.reload(); return null; }
          return r.ok && state ? r.text() : null;
        })
        .then(function (html) {
          if (html === null || !list || pressing || list.contains(document.activeElement)) return;
          if (list.getAttribute('data-last') !== html) { list.innerHTML = html; list.setAttribute('data-last', html); }
        })
        .catch(function () { /* the server is restarting: try again next time */ });
    }, 3000);
  }
  // A button in the list keeps the focus after it's pressed: let go, so the list can refresh.
  if (list) list.addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) setTimeout(function () { b.blur(); }, 1000); });

  Array.prototype.forEach.call(document.querySelectorAll('select[data-submit]'), function (s) {
    s.addEventListener('change', function () { s.form.submit(); });
  });

  var pick = document.getElementById('pick');
  if (pick) {
    var button = pick.querySelector('[data-count]');
    var all = pick.querySelector('[data-all]');
    var boxes = Array.prototype.slice.call(pick.querySelectorAll('input[name=post]'));
    var update = function () {
      var n = boxes.filter(function (b) { return b.checked; }).length;
      button.textContent = button.getAttribute('data-count') + (n ? ' (' + n + ')' : '');
      button.disabled = n === 0;
      all.textContent = n && n === boxes.length ? 'Untick all' : 'Tick all';
      all.disabled = boxes.length === 0;
    };
    pick.addEventListener('change', update);
    all.addEventListener('click', function () {
      var on = !boxes.every(function (b) { return b.checked; });
      boxes.forEach(function (b) { b.checked = on; });
      update();
    });
    // Coming back with the browser's Back button can bring ticks back too
    window.addEventListener('pageshow', update);
    update();
  }
}());
