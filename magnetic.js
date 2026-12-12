/* Magnetic buttons: buttons, nav links, chips and copy buttons lean a few pixels towards the pointer while it
   is over them, then ease back when it leaves. Loaded by shared.js, and only for a mouse or trackpad (a fine
   pointer that can hover) with reduced motion off. It also holds still while the homepage's Pause motion
   button is set to paused. It moves elements with the CSS `translate` property, so it never fights a
   `transform` set elsewhere, and it never changes layout. No dependencies. */
(function () {
  'use strict';
  if (!window.matchMedia || !window.requestAnimationFrame) return;
  var reduceMq = window.matchMedia('(prefers-reduced-motion: reduce)');
  var fineMq = window.matchMedia('(hover: hover) and (pointer: fine)');

  /* [selector, pull (share of the pointer's offset from the centre), cap in px]. Inline text links are left
     alone so that reading stays steady. */
  var KINDS = [
    /* Design audit, 12 Dec: only the closing email buttons lean, and gently. On the hero the speck ring is the
       pointer effect, and nav links, chips and copy buttons moving in turn made the site feel busy. */
    ['.cta-band .btn-lead, .contact .btn-lead', 0.12, 3]
  ];
  var SELECTOR = KINDS.map(function (k) { return k[0]; }).join(', ');

  function paused() {
    if (reduceMq.matches || !fineMq.matches) return true;
    var t = document.querySelector('.motion-toggle');
    return !!(t && !t.hidden && /play/i.test(t.textContent));   /* label reads "Play motion" while paused */
  }

  function settingsFor(el) {
    for (var i = 0; i < KINDS.length; i++) if (el.matches(KINDS[i][0])) return KINDS[i];
    return KINDS[0];
  }

  /* Each moving element keeps its own spring state; the loop runs only while something is still moving. */
  var live = [], running = false;
  function state(el) {
    if (!el._mag) el._mag = { el: el, x: 0, y: 0, tx: 0, ty: 0 };
    return el._mag;
  }
  function tick() {
    for (var i = live.length - 1; i >= 0; i--) {
      var s = live[i];
      s.x += (s.tx - s.x) * 0.18;
      s.y += (s.ty - s.y) * 0.18;
      if (Math.abs(s.tx - s.x) < 0.05 && Math.abs(s.ty - s.y) < 0.05) {
        s.x = s.tx; s.y = s.ty;
        if (!s.tx && !s.ty) { s.el.style.translate = ''; live.splice(i, 1); continue; }
      }
      s.el.style.translate = s.x.toFixed(2) + 'px ' + s.y.toFixed(2) + 'px';
    }
    running = live.length > 0;
    if (running) window.requestAnimationFrame(tick);
  }
  function wake(s) {
    if (live.indexOf(s) < 0) live.push(s);
    if (!running) { running = true; window.requestAnimationFrame(tick); }
  }

  function onMove(e) {
    if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    var el = e.currentTarget;
    if (paused()) { release(el); return; }
    var s = state(el), k = settingsFor(el);
    /* The measured box includes the current lean, so take it off to find the resting centre */
    var r = el.getBoundingClientRect();
    var cx = r.left + r.width / 2 - s.x, cy = r.top + r.height / 2 - s.y;
    var cap = k[2];
    s.tx = Math.max(-cap, Math.min(cap, (e.clientX - cx) * k[1]));
    s.ty = Math.max(-cap, Math.min(cap, (e.clientY - cy) * k[1]));
    wake(s);
  }
  function release(el) {
    var s = el._mag;
    if (!s) return;
    s.tx = 0; s.ty = 0;
    wake(s);
  }
  function onLeave(e) { release(e.currentTarget); }

  function bind(el) {
    if (el._magBound) return;
    el._magBound = true;
    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    el.addEventListener('blur', onLeave);
  }
  function bindAll(root) { [].forEach.call((root || document).querySelectorAll(SELECTOR), bind); }

  bindAll();

  /* Pages that add buttons later (filters, the music pages) get the effect too */
  if ('MutationObserver' in window) {
    var pending = false;
    new MutationObserver(function () {
      if (pending) return;
      pending = true;
      window.requestAnimationFrame(function () { pending = false; bindAll(); });
    }).observe(document.body, { childList: true, subtree: true });
  }

  /* Turning on reduced motion, or pressing Pause motion, lets everything settle straight back */
  function settleAll() {
    [].forEach.call(document.querySelectorAll(SELECTOR), function (el) {
      if (el._mag) { el._mag.x = el._mag.y = el._mag.tx = el._mag.ty = 0; el.style.translate = ''; }
    });
    live.length = 0;
  }
  if (reduceMq.addEventListener) reduceMq.addEventListener('change', function () { if (reduceMq.matches) settleAll(); });
  var mt = document.querySelector('.motion-toggle');
  if (mt) mt.addEventListener('click', function () { setTimeout(function () { if (paused()) settleAll(); }, 0); });
})();
