/* Scroll-drawn timeline. Usage: <section data-tl-draw> around .group › .entry blocks, plus timeline-draw.css.
   Each group gets a track from its first role to its last; the fill follows a reading line 60% down the
   viewport. Scroll-linked only, so nothing moves on its own and no pause control is needed. */
(function () {
  'use strict';
  var root = document.querySelector('[data-tl-draw]');
  if (!root) return;
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  var groups = [];

  Array.prototype.forEach.call(root.querySelectorAll('.group'), function (g) {
    var entries = g.querySelectorAll('.entry');
    if (!entries.length) return;
    var track = document.createElement('span');
    track.className = 'tl-track';
    track.setAttribute('aria-hidden', 'true');
    track.innerHTML = '<span class="tl-fill"></span>';
    g.appendChild(track);
    var dots = Array.prototype.map.call(entries, function (e) {
      var d = document.createElement('span');
      d.className = 'tl-dot';
      d.setAttribute('aria-hidden', 'true');
      g.appendChild(d);
      return { entry: e, el: d, y: 0 };
    });
    groups.push({ el: g, track: track, fill: track.firstChild, dots: dots, top: 0, h: 0 });
  });
  if (!groups.length) return;
  root.classList.add('tl-on');

  /* Dot sits level with the role title; the track runs from the first dot to the last. */
  function measure() {
    groups.forEach(function (gr) {
      var gTop = gr.el.getBoundingClientRect().top;
      gr.dots.forEach(function (d) {
        var role = d.entry.querySelector('.entry-role') || d.entry;
        var r = role.getBoundingClientRect();
        d.y = r.top - gTop + Math.min(r.height, 28) / 2;
        d.el.style.top = d.y + 'px';
      });
      gr.top = gr.dots[0].y;
      gr.h = Math.max(gr.dots[gr.dots.length - 1].y - gr.top, 0);
      gr.track.style.top = gr.top + 'px';
      gr.track.style.height = gr.h + 'px';
    });
    draw();
  }

  var ticking = false;
  function draw() {
    ticking = false;
    var line = window.innerHeight * 0.6;
    groups.forEach(function (gr) {
      var gTop = gr.el.getBoundingClientRect().top;
      var reached = line - gTop;
      var p = reduce.matches ? 1 : gr.h ? Math.min(Math.max((reached - gr.top) / gr.h, 0), 1) : (reached >= gr.top ? 1 : 0);
      gr.fill.style.setProperty('--tl-p', p.toFixed(4));
      gr.dots.forEach(function (d) { d.el.classList.toggle('is-reached', reduce.matches || reached >= d.y - 1); });
    });
  }
  function onScroll() { if (!ticking) { ticking = true; requestAnimationFrame(draw); } }

  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', measure);
  if ('ResizeObserver' in window) new ResizeObserver(measure).observe(root);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
  if (reduce.addEventListener) reduce.addEventListener('change', draw);
  measure();
})();
