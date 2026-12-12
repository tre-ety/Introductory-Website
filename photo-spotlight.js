/* Photo spotlight (Photography page): the pointer works like a torch over the gallery.
   While a mouse or trackpad is over the grid, every tile dims and a soft circle of light follows the pointer,
   reaching across neighbouring tiles. Nothing changes on touch screens, for keyboard users or under reduced motion.
   Self-contained: it adds its own styles and only reads #gallery. Loaded with defer from photography.html. */
(function () {
  var gallery = document.getElementById('gallery');
  if (!gallery || !window.matchMedia) return;
  var fine = window.matchMedia('(hover: hover) and (pointer: fine)');
  var still = window.matchMedia('(prefers-reduced-motion: reduce)');

  var css = document.createElement('style');
  css.textContent =
    '#gallery { position: relative; }' +
    /* The veil sits on each tile, so the cream gaps between tiles never darken. Its centre is the torch position
       (on the gallery) minus the tile's own offset, so one circle of light spans several tiles. */
    '#gallery .photo::after { content: ""; position: absolute; inset: 0; z-index: 1; pointer-events: none;' +
    '  background: radial-gradient(circle var(--spot-r, 340px) at calc(var(--spot-x, -999px) - var(--tile-x, 0px)) calc(var(--spot-y, -999px) - var(--tile-y, 0px)),' +
    '    rgba(13,11,10,0) 0, rgba(13,11,10,0) 45%, rgba(13,11,10,.08) 72%, rgba(13,11,10,.18) 100%);   /* softer since the 12 Dec audit (was .3/.56) */' +
    '  opacity: 0; transition: opacity .35s cubic-bezier(.2,.7,.2,1); }' +
    '#gallery.is-lit .photo::after { opacity: 1; }' +
    '#gallery .photo-cap { z-index: 2; }' +
    '@media (prefers-reduced-motion: reduce), (hover: none), (pointer: coarse) { #gallery .photo::after { display: none; } }';
  document.head.appendChild(css);

  var on = false, raf = 0;
  var target = { x: 0, y: 0 }, pos = { x: 0, y: 0 }, client = null;

  /* Tile offsets are read once per visit (and on resize), never on every move */
  function measure() {
    [].forEach.call(gallery.children, function (t) {
      t.style.setProperty('--tile-x', t.offsetLeft + 'px');
      t.style.setProperty('--tile-y', t.offsetTop + 'px');
    });
  }
  function toGallery() {
    var r = gallery.getBoundingClientRect();
    target.x = client.x - r.left; target.y = client.y - r.top;
  }
  function paint() {
    raf = 0;
    /* A short ease so the light trails the pointer a little, like a hand-held torch */
    pos.x += (target.x - pos.x) * 0.28; pos.y += (target.y - pos.y) * 0.28;
    gallery.style.setProperty('--spot-x', pos.x.toFixed(1) + 'px');
    gallery.style.setProperty('--spot-y', pos.y.toFixed(1) + 'px');
    if (Math.abs(target.x - pos.x) > 0.5 || Math.abs(target.y - pos.y) > 0.5) raf = requestAnimationFrame(paint);
  }
  function kick() { if (!raf) raf = requestAnimationFrame(paint); }

  function enter(e) {
    if (e.pointerType !== 'mouse' || !fine.matches || still.matches) return;
    measure();
    client = { x: e.clientX, y: e.clientY }; toGallery();
    pos.x = target.x; pos.y = target.y; /* light starts where the pointer comes in, no sweep from a corner */
    on = true; gallery.classList.add('is-lit'); kick();
  }
  function move(e) {
    if (!on) { enter(e); return; }
    client = { x: e.clientX, y: e.clientY }; toGallery(); kick();
  }
  function leave() { on = false; client = null; gallery.classList.remove('is-lit'); }

  gallery.addEventListener('pointerenter', enter);
  gallery.addEventListener('pointermove', move);
  gallery.addEventListener('pointerleave', leave);
  /* Scrolling with the pointer still on the grid keeps the light under it */
  window.addEventListener('scroll', function () { if (on && client) { toGallery(); kick(); } }, { passive: true });
  window.addEventListener('resize', function () { if (on) measure(); });
  /* A filter chip moves tiles around: re-measure on the next visit (the chips sit outside the grid) */
  [fine, still].forEach(function (m) { if (m.addEventListener) m.addEventListener('change', leave); });
})();
