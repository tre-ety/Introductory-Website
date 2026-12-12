/* Command palette: Ctrl+K (Cmd+K on a Mac) or the Search button in the nav jumps to any page, post or case.
   Loaded lazily by shared.js on first use, so it costs nothing on page load. Self-contained: its styles are
   injected here. Accessibility: a modal <dialog> (the page behind is inert), Tab is kept inside, Esc closes,
   the input is an ARIA combobox over a listbox, and a live region reads out how many results match.
   Writing posts are read from /writing on first open, so a newly published post appears without edits here.
   The private /lyrics/ tool is deliberately never listed. */
(function () {
  'use strict';
  if (window.sitePalette) return;

  var PAGES = [
    ['/', 'About', 'Home, introduction, product owner, london'],
    ['/work', 'Work', 'Case studies, projects, results'],
    ['/writing', 'Writing', 'Blog, posts, musings, articles'],
    ['/research', 'Research', 'Dissertation, deep dive, policy, study'],
    ['/experience', 'Experience', 'Jobs, roles, career, cv'],
    ['/education', 'Education', 'Queen Mary, QMUL, degree, PSPO, certificates'],
    ['/photography', 'Photography', 'Photos, gallery, wildlife, lens'],
    ['/socials', 'Socials', 'Contact, email, LinkedIn, Instagram, find me online'],
    ['/now', 'Now', 'What I am up to, current, this month'],
    ['/listening', 'Listening', 'Music, Spotify, now playing'],
    ['/year-in-music', 'Year in music', 'Music, Spotify, top artists, wrapped'],
    ['/timeline', 'Timeline', 'Cebu to London, history, journey'],
    ['/uses', 'Uses', 'Toolkit, tools, apps, kit'],
    ['/colophon', 'Colophon', 'How this site is built, fonts, credits']
  ];
  var CASES = [
    ['/work#cirql', 'Driving growth at CIRQL, from research to roadmap', 'Product, growth'],
    ['/work#living-wage', 'Taking the V&A Living Wage campaign to Tower Hamlets Town Hall', 'Citizens UK, organising'],
    ['/work#st-john', 'Earning media for first aid and volunteer recruitment', 'St John Ambulance, communications, PR'],
    ['/work#varaha', 'Coal market intelligence for an Indian infrastructure firm', 'Varaha Infra, research'],
    ['/work#mayerfeld', 'An AI project-management automation and a go/no-go business case', 'Mayerfeld, AI, business case']
  ];
  /* Fallback if /writing cannot be fetched; replaced by the live list when it can. */
  var POSTS = [
    ['/writing/policy-to-poster', 'From policy brief to poster: making campaign material people read'],
    ['/writing/dynamic-qr-codes', 'Dynamic QR codes as a cheap analytics layer'],
    ['/writing/live-streams', 'Thirty-five live streams and what they taught me about early community growth'],
    ['/writing/competitor-analysis', 'Competitor analysis in two hours instead of a day'],
    ['/writing/one-roadmap', 'One roadmap, four departments'],
    ['/writing/testable-criteria', 'Writing acceptance criteria a developer can actually test'],
    ['/writing/ticket-memory', 'The ticket is the product’s memory'],
    ['/writing/organising', 'What organising taught me about product'],
    ['/writing/check-the-data', 'Check the data before you describe the product'],
    ['/writing/ai-judgement', 'AI for speed, people for judgement']
  ];

  function items() {
    var out = [];
    PAGES.forEach(function (p) { out.push({ href: p[0], title: p[1], keys: p[2], group: 'Pages' }); });
    POSTS.forEach(function (p) { out.push({ href: p[0], title: p[1], keys: 'post blog writing', group: 'Writing' }); });
    CASES.forEach(function (p) { out.push({ href: p[0], title: p[1], keys: p[2] + ' case study work', group: 'Work' }); });
    return out;
  }

  var postsLoaded = false;
  function loadPosts() {
    if (postsLoaded || !window.fetch || !window.DOMParser) return;
    postsLoaded = true;
    fetch('/writing', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (html) {
      if (!html) return;
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var seen = {}, list = [];
      [].forEach.call(doc.querySelectorAll('main a[href^="/writing/"]'), function (a) {
        var href = a.getAttribute('href').split('#')[0], title = a.textContent.replace(/\s+/g, ' ').trim();
        if (!seen[href] && title && /^\/writing\/[a-z0-9-]+$/.test(href)) { seen[href] = 1; list.push([href, title]); }
      });
      if (list.length) { POSTS = list; if (dlg && dlg.open) render(); }
    }).catch(function () {});
  }

  /* Matching: every word typed must appear; a title hit outranks a keyword hit, a word start outranks a middle. */
  function norm(s) { return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[‘’]/g, "'"); }
  function score(it, words) {
    var t = norm(it.title), k = norm(it.keys + ' ' + it.href), s = 0;
    for (var i = 0; i < words.length; i++) {
      var w = words[i], ti = t.indexOf(w);
      if (ti > -1) s += (ti === 0 ? 30 : /[\s\-:,(]/.test(t.charAt(ti - 1)) ? 20 : 8);
      else if (k.indexOf(w) > -1) s += 4;
      else return -1;
    }
    return s;
  }
  function esc(s) { return s.replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function highlight(title, words) {
    if (!words.length) return esc(title);
    var n = norm(title), marks = new Array(title.length);
    words.forEach(function (w) { var i = n.indexOf(w); if (i > -1) for (var j = i; j < i + w.length; j++) marks[j] = 1; });
    var out = '', open = false;
    for (var c = 0; c < title.length; c++) {
      if (marks[c] && !open) { out += '<mark>'; open = true; }
      if (!marks[c] && open) { out += '</mark>'; open = false; }
      out += esc(title.charAt(c));
    }
    return out + (open ? '</mark>' : '');
  }

  var CSS =
    '.cmdk{padding:0;border:1px solid var(--line-2,rgba(13,11,10,.18));border-radius:var(--radius-card,12px);background:var(--bg,#FBFAF7);color:var(--ink,#0D0B0A);' +
      'width:min(620px,calc(100vw - 32px));max-height:min(560px,calc(100dvh - 96px));margin:12vh auto auto;box-shadow:0 24px 60px -20px rgba(13,11,10,.35);overflow:hidden}' +
    '.cmdk[open]{display:flex;flex-direction:column}' +
    '.cmdk::backdrop{background:rgba(13,11,10,.32)}' +
    '@media (prefers-reduced-motion:no-preference){.cmdk[open]{animation:cmdk-in .16s ease-out}@keyframes cmdk-in{from{opacity:0;transform:translateY(-6px)}}}' +
    '.cmdk-head{display:flex;align-items:center;gap:10px;padding:0 14px 0 18px;border-bottom:1px solid var(--line,rgba(13,11,10,.09))}' +
    '.cmdk-head svg{width:18px;height:18px;flex:none;color:var(--muted,rgba(13,11,10,.66))}' +
    '.cmdk-input{flex:1;min-width:0;height:58px;border:0;background:none;font:inherit;font-size:var(--t-md,17px);color:inherit;outline:none}' +
    '.cmdk-input::placeholder{color:var(--dim,rgba(13,11,10,.6))}' +
    '.cmdk-esc{flex:none;font:inherit;font-size:var(--t-xs,13px);color:var(--muted,rgba(13,11,10,.66));border:1px solid var(--line-2,rgba(13,11,10,.18));border-radius:var(--radius-chip,4px);padding:3px 8px;min-height:28px}' +
    '.cmdk-esc:hover{color:var(--ink,#0D0B0A);background:var(--panel,#F3F0EB)}' +
    '.cmdk-list{overflow-y:auto;overscroll-behavior:contain;padding:6px 8px 10px;margin:0;list-style:none}' +
    '.cmdk-group{font-size:var(--t-xs,13px);font-weight:600;color:var(--dim,rgba(13,11,10,.6));padding:12px 12px 6px;letter-spacing:.02em}' +
    '.cmdk-opt{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:10px 12px;border-radius:var(--radius-pill,6px);cursor:pointer;font-size:var(--t-sm,15px);line-height:1.35;min-height:44px}' +
    '.cmdk-opt[aria-selected="true"]{background:var(--lead-soft,rgba(30,85,92,.12));color:var(--ink,#0D0B0A)}' +
    '.cmdk-opt mark{background:none;color:var(--lead-ink,#1E555C);font-weight:600}' +
    '.cmdk-path{flex:none;font-size:var(--t-xs,13px);color:var(--dim,rgba(13,11,10,.6))}' +
    '.cmdk-empty{padding:28px 12px;text-align:center;color:var(--muted,rgba(13,11,10,.66));font-size:var(--t-sm,15px)}' +
    '.cmdk-foot{display:flex;gap:16px;flex-wrap:wrap;padding:10px 18px;border-top:1px solid var(--line,rgba(13,11,10,.09));font-size:var(--t-xs,13px);color:var(--dim,rgba(13,11,10,.6))}' +
    '.cmdk-foot kbd,.cmdk-esc kbd{font:inherit}' +
    '.cmdk-x{display:none}' +
    /* touch and phones: a 44px "Close" instead of the Esc key hint */
    '@media (max-width:600px),(hover:none){.cmdk-esc{min-height:44px;min-width:44px;padding:0 12px}.cmdk-esc kbd{display:none}.cmdk-x{display:inline}}' +
    '.cmdk-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}' +
    '@media (max-width:600px){.cmdk{margin-top:12px;max-height:calc(100dvh - 24px)}.cmdk-path,.cmdk-foot{display:none}}' +
    'html.cmdk-lock{overflow:hidden}';

  var dlg, input, list, live, opener, results = [], active = 0, liveTimer;

  function build() {
    var style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
    dlg = document.createElement('dialog');
    dlg.className = 'cmdk';
    dlg.setAttribute('aria-label', 'Search the site');
    dlg.innerHTML =
      '<div class="cmdk-head">' +
        '<svg viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg>' +
        '<input class="cmdk-input" type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="cmdk-list" ' +
          'aria-label="Search pages, writing and work" placeholder="Jump to a page, post or case" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go">' +
        '<button type="button" class="cmdk-esc" aria-label="Close search"><kbd>Esc</kbd><span class="cmdk-x">Close</span></button>' +
      '</div>' +
      '<ul class="cmdk-list" id="cmdk-list" role="listbox" aria-label="Results"></ul>' +
      '<p class="cmdk-foot" aria-hidden="true"><span><kbd>↑</kbd> <kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Esc</kbd> close</span></p>' +
      '<p class="cmdk-sr" role="status" aria-live="polite"></p>';
    document.body.appendChild(dlg);
    input = dlg.querySelector('.cmdk-input');
    list = dlg.querySelector('.cmdk-list');
    live = dlg.querySelector('[role="status"]');

    input.addEventListener('input', function () { active = 0; render(); });
    input.addEventListener('keydown', onKey);
    dlg.querySelector('.cmdk-esc').addEventListener('click', close);
    dlg.addEventListener('close', onClosed);
    dlg.addEventListener('cancel', function (e) { e.preventDefault(); close(); });
    /* a click on the backdrop lands on the dialog itself, outside its box */
    dlg.addEventListener('mousedown', function (e) {
      if (e.target !== dlg) return;
      var r = dlg.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
    });
    /* Tab stays inside: the input and the close button are the only stops (results move with the arrows) */
    dlg.addEventListener('keydown', function (e) {
      if (e.key !== 'Tab') return;
      var stops = [input, dlg.querySelector('.cmdk-esc')];
      var i = stops.indexOf(document.activeElement);
      e.preventDefault();
      stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
    });
    list.addEventListener('mousemove', function (e) {
      var li = e.target.closest('.cmdk-opt'); if (!li) return;
      var i = +li.dataset.i; if (i !== active) { active = i; mark(false); }
    });
    list.addEventListener('click', function (e) {
      var li = e.target.closest('.cmdk-opt'); if (!li) return;
      go(results[+li.dataset.i], e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1);
    });
    list.addEventListener('auxclick', function (e) {
      var li = e.target.closest('.cmdk-opt'); if (li && e.button === 1) go(results[+li.dataset.i], true);
    });
  }

  function render() {
    var q = norm(input.value.trim()), words = q ? q.split(/\s+/) : [];
    var all = items();
    if (words.length) {
      results = all.map(function (it, i) { return { it: it, s: score(it, words), i: i }; })
        .filter(function (r) { return r.s > -1; })
        .sort(function (a, b) { return b.s - a.s || a.i - b.i; })
        .map(function (r) { return r.it; });
    } else results = all;
    if (active >= results.length) active = 0;

    var html = '', last = '';
    results.forEach(function (it, i) {
      /* grouped headings only while browsing; ranked results read as one list */
      if (!words.length && it.group !== last) { last = it.group; html += '<li class="cmdk-group" role="presentation">' + it.group + '</li>'; }
      html += '<li class="cmdk-opt" role="option" id="cmdk-o' + i + '" data-i="' + i + '" aria-selected="false">' +
        '<span>' + highlight(it.title, words) + (words.length ? '<span class="cmdk-sr">, ' + it.group + '</span>' : '') + '</span>' +
        '<span class="cmdk-path" aria-hidden="true">' + esc(it.href === '/' ? 'jiomiguelong.uk' : it.href) + '</span></li>';
    });
    if (!results.length) html = '<li class="cmdk-empty" role="presentation">Nothing matches “' + esc(input.value.trim()) + '”. Try a page name or a topic.</li>';
    list.innerHTML = html;
    mark(true);

    clearTimeout(liveTimer);
    liveTimer = setTimeout(function () {
      live.textContent = !words.length ? '' : results.length ? results.length + (results.length === 1 ? ' result' : ' results') : 'No results';
    }, 350);
  }

  function mark(scroll) {
    var opts = list.querySelectorAll('.cmdk-opt');
    [].forEach.call(opts, function (o) { o.setAttribute('aria-selected', String(+o.dataset.i === active)); });
    var cur = opts[active];
    if (cur) {
      input.setAttribute('aria-activedescendant', cur.id);
      if (scroll) cur.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }

  function onKey(e) {
    var n = results.length;
    if (e.key === 'ArrowDown') { e.preventDefault(); if (n) { active = (active + 1) % n; mark(true); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (n) { active = (active - 1 + n) % n; mark(true); } }
    else if (e.key === 'PageDown') { e.preventDefault(); if (n) { active = Math.min(n - 1, active + 5); mark(true); } }
    else if (e.key === 'PageUp') { e.preventDefault(); if (n) { active = Math.max(0, active - 5); mark(true); } }
    else if (e.key === 'Enter') { e.preventDefault(); if (n) go(results[active], e.ctrlKey || e.metaKey || e.shiftKey); }
  }

  function go(it, newTab) {
    if (!it) return;
    if (newTab) { window.open(it.href, '_blank', 'noopener'); return; }
    var here = location.pathname.replace(/\.html$/, '').replace(/\/index$/, '/') || '/';
    var target = it.href.split('#');
    opener = null;   /* moving on: don't pull focus back to the nav button */
    close();
    if (target[0] === here && target[1]) {
      var el = document.getElementById(target[1]);
      if (el) { history.pushState(null, '', '#' + target[1]); el.scrollIntoView(); el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); return; }
    }
    location.href = it.href;
  }

  function open() {
    if (!dlg) build();
    if (dlg.open) { input.select(); return; }
    loadPosts();
    opener = document.activeElement;
    input.value = '';
    active = 0;
    render();
    document.documentElement.classList.add('cmdk-lock');
    dlg.showModal();
    input.focus();
  }
  function close() { if (dlg && dlg.open) dlg.close(); }
  function onClosed() {
    document.documentElement.classList.remove('cmdk-lock');
    live.textContent = '';
    if (opener && opener.focus && document.contains(opener)) opener.focus();
    opener = null;
  }

  window.sitePalette = { open: open, close: close, toggle: function () { (dlg && dlg.open) ? close() : open(); } };
})();
