/* Heading scramble: a page's main headings decode into place the first time they come into view.

   How it stays safe:
   - The real heading text never changes. It is only painted transparent while an aria-hidden copy, one
     absolutely placed letter per real letter, flickers on top. Screen readers, search engines, copy and
     print always get the real words, and nothing can reflow, because the copy takes up no space.
   - Scramble letters are plain ASCII, inside the core font subset (U+0020-007E), so no extra font file loads.
   - Skipped with prefers-reduced-motion, after the homepage's "Pause motion" has been pressed, on long
     headings, and once a heading has played this visit (sessionStorage), so it never repeats.
   - Runs once, for well under a second, so it needs no pause control of its own. */
(function () {
  'use strict';
  var SEL = 'main h1.display:not(.nameplate), main .section-title, main .cta-band h2';
  var MAX_CHARS = 60;
  /* Narrow or overhanging glyphs (f, i, j, l, t, I, /) are left out: they vanish or touch their neighbours */
  var LOWER = 'abcdeghkmnopqrsuvwxyz0123456789#+=*', UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ0123456789#+=*';
  var STEP = 45;        /* ms between glyph changes: slower than every frame, so it reads as decoding, not noise */
  var mq = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  if ((mq && mq.matches) || !('IntersectionObserver' in window) || !document.createRange) return;

  var KEY = 'scr:' + location.pathname;
  var seen = {};
  try { seen = JSON.parse(sessionStorage.getItem(KEY) || '{}'); } catch (e) {}
  function remember(i) { seen[i] = 1; try { sessionStorage.setItem(KEY, JSON.stringify(seen)); } catch (e) {} }

  function paused() {
    var b = document.querySelector('.motion-toggle');
    return !!(b && !b.hidden && /play/i.test(b.textContent));
  }

  var css = document.createElement('style');
  css.textContent =
    '.scr-on, .scr-on * { -webkit-text-fill-color: transparent; }' +
    '.scr-layer { position: absolute; left: 0; top: 0; width: 0; height: 0; pointer-events: none; ' +
    '  -webkit-text-fill-color: currentColor; user-select: none; }' +
    '.scr-on .scr-layer, .scr-on .scr-layer span { -webkit-text-fill-color: currentColor; }' +
    '.scr-layer span { position: absolute; display: flex; justify-content: center; white-space: pre; overflow: visible; }';
  document.head.appendChild(css);

  function rand(s) { return s.charAt(Math.floor(Math.random() * s.length)); }

  /* Each letter only borrows glyphs of about its own width, so the flicker never spills into its neighbours */
  var ctx = document.createElement('canvas').getContext('2d'), pools = {};
  function pool(ch, font, up) {
    var key = font + '|' + ch;
    if (pools[key]) return pools[key];
    ctx.font = font;
    var cand = up ? UPPER : LOWER, w = ctx.measureText(ch).width, out = '';
    for (var i = 0; i < cand.length; i++) {
      var c = cand.charAt(i), cw = ctx.measureText(c).width;
      if (c !== ch && out.indexOf(c) < 0 && Math.abs(cw - w) <= Math.max(w * 0.18, 1)) out += c;
    }
    return (pools[key] = out || ch);
  }

  /* One entry per visible letter: where it sits relative to the heading, and how it is styled */
  function measure(h) {
    var box = h.getBoundingClientRect(), out = [];
    var walk = document.createTreeWalker(h, NodeFilter.SHOW_TEXT, null), node, r = document.createRange();
    while ((node = walk.nextNode())) {
      var cs = getComputedStyle(node.parentNode), t = node.data;
      for (var i = 0; i < t.length; i++) {
        if (/\s/.test(t.charAt(i))) continue;
        r.setStart(node, i); r.setEnd(node, i + 1);
        var rr = r.getClientRects()[0];
        if (!rr || !rr.width) continue;
        out.push({ ch: t.charAt(i), x: rr.left - box.left - h.clientLeft, y: rr.top - box.top - h.clientTop,
          w: rr.width, hgt: rr.height, color: cs.color, font: cs.font, ls: cs.letterSpacing, fvs: cs.fontVariationSettings, ffs: cs.fontFeatureSettings,
          up: /[A-Z]/.test(t.charAt(i)) });
        out[out.length - 1].pool = pool(t.charAt(i), cs.font, out[out.length - 1].up);
      }
    }
    return out;
  }

  function play(h) {
    var letters = measure(h);
    if (!letters.length) return;
    var layer = document.createElement('span');
    layer.className = 'scr-layer';
    layer.setAttribute('aria-hidden', 'true');
    var spans = letters.map(function (l) {
      var s = document.createElement('span');
      s.style.cssText = 'left:' + l.x + 'px;top:' + l.y + 'px;width:' + l.w + 'px;height:' + l.hgt + 'px;' +
        'color:' + l.color + ';font:' + l.font + ';letter-spacing:' + l.ls + ';line-height:' + l.hgt + 'px;' +
        'font-variation-settings:' + l.fvs + ';font-feature-settings:' + l.ffs;
      s.textContent = rand(l.pool);
      layer.appendChild(s);
      return s;
    });
    var oldPos = h.style.position;
    if (getComputedStyle(h).position === 'static') h.style.position = 'relative';
    h.appendChild(layer);
    h.classList.add('scr-on');

    /* Letters settle left to right with a little jitter; total time grows with length but stays short */
    var n = letters.length, total = Math.min(900, 380 + n * 14), start = performance.now(), last = 0;
    var settle = letters.map(function (_, i) { return (i / n) * total * 0.75 + Math.random() * total * 0.25; });
    var done = false;
    function finish() {
      if (done) return;
      done = true;
      h.classList.remove('scr-on');
      if (layer.parentNode) layer.parentNode.removeChild(layer);
      h.style.position = oldPos;
      window.removeEventListener('resize', finish);
    }
    window.addEventListener('resize', finish);
    function tick(now) {
      if (done) return;
      var t = now - start;
      if (t >= total) return finish();
      if (now - last >= STEP) {
        last = now;
        for (var i = 0; i < n; i++) {
          if (t >= settle[i]) { spans[i].textContent = letters[i].ch; continue; }
          spans[i].textContent = rand(letters[i].pool);
        }
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }

  function init() {
    var heads = [].slice.call(document.querySelectorAll(SEL)).filter(function (h, i) {
      h.setAttribute('data-scr', i);
      return !seen[i] && h.textContent.trim().length <= MAX_CHARS;
    });
    if (!heads.length) return;
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) {
        if (!e.isIntersecting) return;
        var h = e.target;
        io.unobserve(h);
        remember(h.getAttribute('data-scr'));
        if (!paused() && !(mq && mq.matches) && !document.hidden) play(h);
      });
    }, { threshold: 0.6, rootMargin: '-8% 0px -8% 0px' });
    heads.forEach(function (h) { io.observe(h); });
  }

  /* Measure only once the real font is in, or letters would be placed for the fallback font */
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(init); else init();
})();
