/* Live music pulse: a small equaliser beside "Listening to" (Now) and "Right now" (Listening) that moves only
   while Spotify says Miguel is playing something. Decorative: Spotify no longer gives tempo or audio features,
   so the bars are not matched to the song.

   No polling of its own. music.js already asks the Worker every 30 s and marks the card `.np.is-playing`;
   this file watches that card and follows it. Labels opt in with `data-music-pulse` and sit in the same
   `.now-item` or `section` as a `[data-now-playing]` box.

   Motion: the equaliser is also its own pause button (choice kept on this device). It holds still with
   prefers-reduced-motion (button hidden, bars stay up as a static "playing" mark), in a background tab
   and when scrolled off screen. */
(function () {
  'use strict';
  var KEY = 'musicPulsePaused';
  var reduceQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  function stored() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function store(v) { try { if (v) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY); } catch (e) {} }
  var paused = stored();
  var pulses = [];

  [].forEach.call(document.querySelectorAll('[data-music-pulse]'), function (label) {
    var scope = label.closest('.now-item, section');
    var box = scope && scope.querySelector('[data-now-playing]');
    if (!box) return;
    box.classList.add('has-music-pulse');   /* music.css hides the card's own small bars: one equaliser is enough */

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'music-pulse';
    btn.hidden = true;
    for (var i = 0; i < 4; i++) btn.appendChild(document.createElement('i'));
    label.classList.add('has-pulse');
    label.appendChild(btn);

    var p = { btn: btn, box: box, onScreen: true };
    pulses.push(p);
    btn.addEventListener('click', function () { paused = !paused; store(paused); syncAll(); });

    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (es) { p.onScreen = es[0].isIntersecting; sync(p); }).observe(btn);
    }
    new MutationObserver(function () { sync(p); }).observe(box, { childList: true, subtree: true });
    sync(p);
  });
  if (!pulses.length) return;

  function sync(p) {
    var playing = !!p.box.querySelector('.np.is-playing');
    var reduce = reduceQ.matches;
    p.btn.hidden = !playing;
    p.btn.classList.toggle('is-still', reduce || paused);
    p.btn.classList.toggle('is-idle', !p.onScreen || document.hidden);
    if (reduce) {
      /* nothing moves, so there is nothing to pause: keep it out of the tab order and away from screen readers */
      p.btn.disabled = true;
      p.btn.setAttribute('aria-hidden', 'true');
      p.btn.removeAttribute('aria-pressed');
      p.btn.removeAttribute('aria-label');
    } else {
      p.btn.disabled = false;
      p.btn.removeAttribute('aria-hidden');
      p.btn.setAttribute('aria-pressed', String(paused));
      p.btn.setAttribute('aria-label', 'Pause the music animation');
      p.btn.title = paused ? 'Play the music animation' : 'Pause the music animation';
    }
  }
  function syncAll() { pulses.forEach(sync); }
  document.addEventListener('visibilitychange', syncAll);
  if (reduceQ.addEventListener) reduceQ.addEventListener('change', syncAll);
  window.addEventListener('storage', function (e) { if (e.key === KEY) { paused = stored(); syncAll(); } });
})();
