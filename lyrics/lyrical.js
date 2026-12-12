// Lyrical: the lyrics screen's behaviour. Loaded by /lyrics/index.html as a classic script (not a module), so
// its functions are page globals, which the test scripts in _not-for-repo/lyrics-tests rely on. Kept in its own
// file so the Content Security Policy needs no 'unsafe-inline' for scripts.
'use strict';

/* ---------- Configuration ---------- */
// Jio's Spotify developer app. A Client ID is public by design (PKCE has no secret); in Development
// Mode only accounts listed under User Management in the Spotify dashboard can sign in with it.
const DEFAULT_CLIENT_ID = 'd30acb6acac8486c9efc2a7b7eae6253';
// Reading what plays, plus (12 Dec) controlling playback and the "Lyrics favourites" playlist. Tokens from
// before 12 Dec lack the newer scopes: the lyrics keep working and the controls offer "Reconnect Spotify".
const SCOPES = 'user-read-currently-playing user-read-playback-state user-modify-playback-state ' +
  'playlist-read-private playlist-modify-private playlist-modify-public';
const CONTROL_SCOPES = ['user-modify-playback-state', 'playlist-read-private', 'playlist-modify-private'];
const POLL_PLAYING_MS = 2000;     // how often to re-check Spotify while music plays (finds a seek within 2 s)
const POLL_PAUSED_MS = 5000;      // while paused
const POLL_IDLE_MS = 10000;       // nothing playing
const HUD_TIMEOUT_MS = 5000;
const LYRICS_CACHE_MAX = 60;
const KEY = {
  clientId: 'lyricsScreen.clientId',
  tokens: 'lyricsScreen.tokens',
  verifier: 'lyricsScreen.pkceVerifier',
  state: 'lyricsScreen.oauthState',
  offset: 'lyricsScreen.offsetMs',
  cache: 'lyricsScreen.lyricsCache',
  theme: 'lyricsScreen.theme',   // the old "Look", read once to carry it over
  style: 'lyricsScreen.style',
  font: 'lyricsScreen.font',
  scale: 'lyricsScreen.scale',
  favStyles: 'lyricsScreen.favStyles',   // favourites, oldest first
  favFonts: 'lyricsScreen.favFonts',
};

/* ---------- Small helpers ---------- */
const $ = (id) => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
  json(k) { try { return JSON.parse(this.get(k)); } catch { return null; } },
};

function clientId() { return store.get(KEY.clientId) || DEFAULT_CLIENT_ID; }
let editingClientId = false;

function redirectUri() {
  // Normalise so /lyrics/ and /lyrics/index.html register as the same URI.
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

/* ---------- Spotify sign-in (Authorization Code with PKCE, no server needed) ---------- */
function randomString(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}
function base64Url(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function startSignIn() {
  const id = clientId();
  if (!id) return;
  const verifier = randomString(64);
  const state = randomString(16);
  store.set(KEY.verifier, verifier);
  store.set(KEY.state, state);
  const challenge = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const params = new URLSearchParams({
    client_id: id, response_type: 'code', redirect_uri: redirectUri(),
    scope: SCOPES, code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  location.assign('https://accounts.spotify.com/authorize?' + params);
}

async function tokenRequest(body) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || ('HTTP ' + res.status));
    err.code = data.error;
    throw err;
  }
  return data;
}
function saveTokens(data, previousRefresh, previousScope) {
  const tokens = {
    access: data.access_token,
    // Spotify may rotate the refresh token; keep the old one if none is returned.
    refresh: data.refresh_token || previousRefresh,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    scope: data.scope || previousScope || '',   // what Spotify actually granted (space-separated)
  };
  store.set(KEY.tokens, JSON.stringify(tokens));
  return tokens;
}
async function handleCallback() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return false;
  history.replaceState(null, '', redirectUri());
  if (q.get('error')) throw new Error('Spotify sign-in was cancelled or refused (' + q.get('error') + ').');
  if (q.get('state') !== store.get(KEY.state)) throw new Error('Sign-in check failed (state mismatch). Please try again.');
  const data = await tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'), redirect_uri: redirectUri(),
    client_id: clientId(), code_verifier: store.get(KEY.verifier),
  });
  store.del(KEY.verifier); store.del(KEY.state);
  saveTokens(data);
  return true;
}

let refreshing = null;
async function accessToken(forceRefresh = false) {
  const tokens = store.json(KEY.tokens);
  if (!tokens) throw Object.assign(new Error('Not signed in'), { code: 'signed_out' });
  if (!forceRefresh && Date.now() < tokens.expiresAt - 60000) return tokens.access;
  if (!refreshing) {
    refreshing = tokenRequest({
      grant_type: 'refresh_token', refresh_token: tokens.refresh, client_id: clientId(),
    }).then((data) => saveTokens(data, tokens.refresh, tokens.scope).access)
      .catch((err) => {
        if (err.code === 'invalid_grant' || err.code === 'invalid_client') {
          store.del(KEY.tokens);
          err.code = 'signed_out';
        }
        throw err;
      })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

/* ---------- Spotify: what's playing ---------- */
async function fetchNowPlaying(retried = false) {
  const token = await accessToken();
  const sentAt = performance.now();
  const res = await fetch('https://api.spotify.com/v1/me/player/currently-playing?market=from_token', {
    headers: { Authorization: 'Bearer ' + token },
  });
  const receivedAt = performance.now();
  if (res.status === 401 && !retried) { await accessToken(true); return fetchNowPlaying(true); }
  if (res.status === 204) return { nothing: true };
  if (res.status === 429) {
    const wait = Number(res.headers.get('Retry-After')) || 30;
    throw Object.assign(new Error('Rate limited'), { code: 'rate_limited', waitMs: wait * 1000 });
  }
  if (res.status === 403) {
    throw Object.assign(new Error('Spotify refused access (403). Check the app owner has Premium and that your account is listed under User Management in the Spotify developer dashboard.'), { code: 'forbidden' });
  }
  if (!res.ok) throw new Error('Spotify error ' + res.status);
  const data = await res.json();
  // Treat the progress value as true at the midpoint of the request.
  return { data, sentAt, receivedAt, sampledAt: (sentAt + receivedAt) / 2 };
}

/* ---------- Lyrics (LRCLIB) ---------- */
function cleanTitle(title) {
  return title
    .replace(/\s*[([](?:feat\.?|ft\.?|with)\s[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+.*(?:remaster|version|edit|live|mono|stereo|mix|demo|acoustic).*$/i, '')
    .trim();
}
function parseLrc(lrc) {
  const lines = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) {
      const t = (parseInt(m[1], 10) * 60 + parseFloat(m[2].replace(':', '.'))) * 1000;
      lines.push({ t, text });
    }
  }
  return lines.sort((a, b) => a.t - b.t);
}
function toLyrics(record) {
  if (!record) return { kind: 'none' };
  if (record.instrumental) return { kind: 'instrumental' };
  if (record.syncedLyrics) {
    const lines = parseLrc(record.syncedLyrics);
    if (lines.length) return { kind: 'synced', lines };
  }
  if (record.plainLyrics) {
    const lines = record.plainLyrics.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((text) => ({ text }));
    if (lines.length) return { kind: 'plain', lines };
  }
  return { kind: 'none' };
}
async function lrclib(path, params) {
  const res = await fetch('https://lrclib.net/api/' + path + '?' + new URLSearchParams(params));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('LRCLIB error ' + res.status);
  return res.json();
}
function cacheGet(id) {
  const hit = (store.json(KEY.cache) || {})[id];
  // Re-check songs that had no lyrics once a day, in case someone has added them to LRCLIB.
  if (hit && hit.record === null && Date.now() - hit.at > 86400000) return undefined;
  return hit;
}
function cachePut(id, record) {
  const cache = store.json(KEY.cache) || {};
  cache[id] = { record, at: Date.now() };
  const ids = Object.keys(cache);
  if (ids.length > LYRICS_CACHE_MAX) {
    ids.sort((a, b) => cache[a].at - cache[b].at).slice(0, ids.length - LYRICS_CACHE_MAX).forEach((k) => delete cache[k]);
  }
  store.set(KEY.cache, JSON.stringify(cache));
}
async function findLyrics(item) {
  const cached = cacheGet(item.id);
  if (cached) return toLyrics(cached.record);

  const artist = item.artists?.[0]?.name || '';
  const album = item.album?.name || '';
  const duration = Math.round(item.duration_ms / 1000);
  const titles = [...new Set([item.name, cleanTitle(item.name)])];

  let record = null;
  for (const title of titles) {
    record = await lrclib('get', { track_name: title, artist_name: artist, album_name: album, duration });
    if (record) break;
  }
  if (!record) {
    // Fallback: search, then keep only results within a few seconds of the track length.
    const results = await lrclib('search', { track_name: cleanTitle(item.name), artist_name: artist }) || [];
    const close = results.filter((r) => Math.abs((r.duration || 0) - duration) <= 4);
    record = close.find((r) => r.syncedLyrics) || close.find((r) => r.plainLyrics || r.instrumental) || null;
  }
  // Keep only what toLyrics() uses: the timed lyrics, or the plain text when there are none that parse.
  if (record) {
    const synced = record.syncedLyrics && parseLrc(record.syncedLyrics).length ? record.syncedLyrics : null;
    record = { instrumental: !!record.instrumental, syncedLyrics: synced, plainLyrics: synced ? null : record.plainLyrics || null };
  }
  // Cache misses too (as null) so a song without lyrics isn't searched again on every poll.
  cachePut(item.id, record);
  return toLyrics(record);
}

/* ---------- Playback clock ---------- */
const player = {
  trackId: null, item: null, playing: false,
  progressMs: 0, sampledAt: 0, durationMs: 0,
  lyrics: { kind: 'loading' },
  lyricsLoading: false, lyricsAttempts: 0,
  idleMessage: '',       // shown when there is no track: nothing playing, an advert, a podcast, or a Spotify refusal
  clockGen: 0,           // bumped whenever the playback clock is re-anchored
};
let offsetMs = Number(store.get(KEY.offset)) || 0;

function positionMs() {
  const elapsed = player.playing ? performance.now() - player.sampledAt : 0;
  return player.progressMs + elapsed + offsetMs;
}
/* The song clock. Spotify read progress_ms at some moment between sending our request and our receiving the
   answer, so each answer says the song started (on the performance.now() clock) at about
   mid - progress, give or take half the round trip. Spotify's progress_ms is itself an estimate (the server
   extrapolates from the playing device's last report), so answers carry their own jitter of tens of ms and now
   and then an out-of-date value hundreds of ms behind. So the clock does not trust any one answer:
   - while the same song plays on, it keeps the last few answers and uses the start most of them agree on
     (see clockStart; one noisy or slow answer cannot move it);
   - an answer that puts the song more than OUTLIER_MS further on is a skip forward, believed at once (stale
     answers are only ever behind). One that puts it more than OUTLIER_MS behind is held back and checked again
     1 s later: only if the next answer agrees is it a seek back (or buffering); otherwise it was a stray value
     and is dropped. A jump of more than SEEK_MS either way is a seek straight away.
   - a new track, pause or resume starts afresh, followed by two quick checks. */
const clock = { samples: [], track: null, pending: null };
const CLOCK_KEEP = 9;           // answers kept (about 18 s of song)
const OUTLIER_MS = 250;         // further than this (beyond the round trip) from the clock: check before believing
const SEEK_MS = 2000;           // further than this: a seek, believed at once
let clockFresh = 0;             // answers to fetch quickly after the clock was reset or an answer was held back
const CLOCK_PAD_MS = 25;         // Spotify's own jitter, added to each answer's round-trip window
function clockStart() {
  // Marzullo's algorithm (as NTP uses): the start time that the most answers' windows agree on, and the middle
  // of that agreement. With clean answers this is the intersection of all of them (precise to a few ms); a stray
  // answer is simply outvoted instead of dragging the clock.
  const edges = [];
  for (const x of clock.samples) { const w = x.w + CLOCK_PAD_MS; edges.push([x.s - w, -1], [x.s + w, 1]); }
  edges.sort((p, q) => p[0] - q[0] || p[1] - q[1]);   // opening edges first at equal times
  let count = 0, best = 0, lo = 0, hi = 0;
  for (let i = 0; i < edges.length; i++) {
    count -= edges[i][1];
    if (count > best) { best = count; lo = edges[i][0]; hi = edges[i + 1][0]; }
  }
  return (lo + hi) / 2;
}
function anchorTo(start, force) {
  // start: performance.now() at which the song (with progress 0) would have started
  const was = player.sampledAt - player.progressMs;
  if (!force && Math.abs(start - was) < 4) return;   // no visible change
  if (!force && start > was && player.lyrics.kind === 'synced') {
    // A correction that moves the song back must not take back a line already shown: go back only as far as
    // the start of the line on screen; later answers carry on from there.
    const now = performance.now(), lines = player.lyrics.lines;
    const shown = currentIndex(lines, now - was + offsetMs + lineLead);
    if (shown >= 0 && currentIndex(lines, now - start + offsetMs + lineLead) < shown) start = Math.min(start, now + offsetMs + lineLead - lines[shown].t);
    if (Math.abs(start - was) < 4) return;
  }
  player.progressMs = 0; player.sampledAt = start;
  player.clockGen++;
}
function applySample(data, sample) {
  const reported = data.progress_ms || 0;
  const sameTrack = data.item && data.item.id === player.trackId;
  const playing = !!data.is_playing;
  const playStateChanged = playing !== player.playing;
  player.playing = playing;
  if (!playing) {
    // Paused: the position is exact and does not move.
    clock.samples = []; clock.pending = null;
    if (playStateChanged || !sameTrack || player.progressMs !== reported || player.sampledAt !== 0) {
      player.progressMs = reported; player.sampledAt = 0; player.clockGen++;
    }
    return;
  }
  const smp = { s: (sample.sentAt + sample.receivedAt) / 2 - reported, w: (sample.receivedAt - sample.sentAt) / 2 };
  const restart = (list) => {
    clock.samples = list; clock.track = player.trackId; clock.pending = null;
    clockFresh = 2;
    anchorTo(clockStart(), true);
  };
  if (!sameTrack || clock.track !== player.trackId || playStateChanged || !clock.samples.length) return restart([smp]);
  const diff = smp.s - clockStart(), d = Math.abs(diff);
  // Allow for the round trip of this answer and of the best answer the clock rests on (wide after a slow one).
  const clockW = Math.min(...clock.samples.map((x) => x.w));
  if (d > SEEK_MS) return restart([smp]);
  // Further on than we thought: out-of-date answers are only ever behind, so this is a skip forward.
  if (diff < -(OUTLIER_MS + smp.w + clockW)) return restart([smp]);
  if (d > OUTLIER_MS + smp.w + clockW) {
    const p = clock.pending;
    if (p && Math.abs(smp.s - p.s) <= OUTLIER_MS + p.w + smp.w) return restart([p, smp]);   // confirmed: a seek
    clock.pending = smp; clockFresh = Math.max(clockFresh, 1);                               // check again soon
    return;
  }
  clock.pending = null;
  clock.samples.push(smp);
  if (clock.samples.length > CLOCK_KEEP) clock.samples.shift();
  anchorTo(clockStart(), false);
}

/* ---------- Rendering ---------- */
const stage = $('stage');
const root = document.documentElement;
/* The lyrics area (#screen): the whole window, less the Style panel while it is open. Layouts size
   themselves to this box, never to the window. It starts at the window's top left corner, so its
   coordinates are the same as getBoundingClientRect()'s. */
const screenEl = $('screen');
const screenW = () => screenEl.clientWidth || window.innerWidth;
const screenH = () => screenEl.clientHeight || window.innerHeight;
/* Portrait styling follows the lyrics area's own shape (CSS reads html.screen-portrait). */
function syncShape() { root.classList.toggle('screen-portrait', screenH() > screenW()); }
syncShape();
let renderedKey = '';   // what is on screen now (style, track, layout generation, line)
let builtKey = '';      // the same without the line: unchanged means a layout can update in place
let layoutGen = 0;      // bumped whenever the screen must be rebuilt (style, font, size, resize, sync)
let started = false;    // nothing is drawn until main() has checked the sign-in
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
function invalidate() { layoutGen++; renderedKey = ''; }
if (reducedMotion.addEventListener) reducedMotion.addEventListener('change', invalidate);
const isPortrait = () => root.classList.contains('screen-portrait');

function setMessage(text) {
  const el = $('message');
  if (text) {
    if (renderedKey === 'msg:' + text && !el.hidden) return;   // already showing (render runs several times a second)
    el.textContent = text; el.hidden = false;
    stage.replaceChildren(); resetStage('message');
    renderedKey = 'msg:' + text; builtKey = '';
  } else { el.hidden = true; }
}
function resetStage(layout, opts = {}) {
  timeline.clear();
  stage.replaceChildren();   // every rebuild starts from an empty screen
  stage.removeAttribute('style');
  delete stage.dataset.block;
  root.style.removeProperty('--fs-fg');   // Colour block sets the full-screen button's colour per block
  stage.dataset.layout = layout;
  stage.dataset.align = opts.align || 'centre';
  stage.dataset.place = opts.place || 'centre';
}
// Latin letters with accents or other marks (À-ÿ without × ÷, Latin Extended, Vietnamese).
const MARKS = /[\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/;
function lineEl(text, cls) {
  const el = document.createElement('div');
  el.className = 'line ' + cls;
  el.textContent = text || '♪';   // lyrics are always inserted as plain text
  if (MARKS.test(el.textContent)) el.classList.add('marks');
  return el;
}
/* How far apart rows of accented capitals must be (in em) for the accents to clear the row above: the
   tallest accented capital above the baseline, plus a small gap above the row's baseline.
   0 when the style and font draw lower case, whose accents ordinary spacing already clears. */
const marksCache = new Map(), marksCanvas = document.createElement('canvas').getContext('2d');
function marksNeed() {
  const cs = getComputedStyle(root);
  const font = `${cs.getPropertyValue('--line-weight').trim() || 700} 100px ${cs.getPropertyValue('--line-font').trim()}`;
  const upper = cs.getPropertyValue('--case').trim() === 'uppercase';
  const key = [font, upper, document.fonts.check(font)].join('|');
  if (!marksCache.has(key)) {
    marksCanvas.font = font;
    const m = (t) => marksCanvas.measureText(t);
    const caps = upper || m('x').actualBoundingBoxAscent > 0.9 * m('X').actualBoundingBoxAscent;
    marksCache.set(key, caps ? m('ÁÉÍÓÚÀÂÑÜ').actualBoundingBoxAscent / 100 + 0.08 : 0);
  }
  return marksCache.get(key);
}
function currentIndex(lines, pos) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= pos) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  return ans;
}
function enter(el) {
  if (!el || reducedMotion.matches) return;
  el.classList.add('enter');
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('enter')));
}

/* Shrink an element's text until it is no taller than maxH. */
function fitHeight(el, maxH) {
  if (!el) return;
  let size = parseFloat(getComputedStyle(el).fontSize);
  let guard = 0;
  while (el.scrollHeight > maxH && size > 14 && guard++ < 40) {
    size *= 0.92;
    el.style.fontSize = size + 'px';
  }
}
/* Height of the text as drawn: glyphs can rise above or drop below a tight line height. */
function inkHeight(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = [...range.getClientRects()].filter((r) => r.height > 0);
  if (!rects.length) return 0;
  return Math.max(...rects.map((r) => r.bottom)) - Math.min(...rects.map((r) => r.top));
}
/* Find the largest font size (up to maxPx) at which the text fits maxW x maxH without breaking words. */
function fillFit(el, maxW, maxH, maxPx, minPx = 16) {
  el.style.maxWidth = maxW + 'px';
  el.style.overflowWrap = 'normal';
  const fits = (px) => {
    el.style.fontSize = px + 'px';
    return el.scrollHeight <= maxH + 1 && inkHeight(el) <= maxH + 1 && el.scrollWidth <= el.clientWidth + 1;
  };
  if (fits(maxPx)) return maxPx;
  if (!fits(minPx)) {               // a single word too long even at the minimum: allow breaking it
    el.style.overflowWrap = 'anywhere';
    fitHeight(el, maxH);
    return parseFloat(el.style.fontSize);
  }
  let lo = minPx, hi = maxPx;
  while (hi - lo > 0.5) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }   // half a pixel is enough
  fits(lo);
  return lo;
}
/* Total height the stage's lines need, including gaps and padding. */
function stageContentHeight() {
  const cs = getComputedStyle(stage);
  const kids = [...stage.children];
  const gap = parseFloat(cs.rowGap) || 0;
  return kids.reduce((h, k) => h + k.getBoundingClientRect().height, 0)
    + gap * Math.max(0, kids.length - 1) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
}
/* Drop the furthest neighbouring lines until everything fits on screen. */
function trimToFit(current, limit = stage.clientHeight) {
  let guard = 0;
  while (stageContentHeight() > limit + 1 && guard++ < 16) {
    const kids = [...stage.children];
    const ci = kids.indexOf(current);
    const afterN = kids.length - 1 - ci;
    if (ci <= 0 && afterN <= 0) break;
    (afterN >= ci ? kids[kids.length - 1] : kids[0]).remove();
  }
}

/* The lines and position everything is drawn from. */
/* Lines are chosen this much ahead of the song clock, so that the frame showing a new line reaches the screen
   at the line's time rather than after building and painting it. Measured on the device: a running average of
   the time from choosing a new line to the frame that shows it (render() and the next frame), 0-80 ms. */
let lineLead = 16;
function noteLineLatency(startedAt) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const took = Math.min(120, performance.now() - startedAt);
    lineLead = Math.max(0, Math.min(80, lineLead * 0.8 + took * 0.2));
  }));
}
function currentView() {
  const L = player.lyrics;
  const pos = positionMs();
  if (L.kind === 'instrumental') return { lines: [{ t: 0, text: '♪' }], idx: 0, synced: false, pos, instrumental: true };
  const synced = L.kind === 'synced';
  const idx = synced
    ? currentIndex(L.lines, pos + (player.playing ? lineLead : 0))
    // Unsynced lyrics: estimate the line from how far through the song we are.
    : Math.min(L.lines.length - 1, Math.max(0, Math.floor((pos / Math.max(player.durationMs, 1)) * L.lines.length)));
  return { lines: L.lines, idx, synced, pos };
}

/* ---------- Layouts ---------- */
const WINDOW_DEFAULTS = { before: [1, 3], after: [2, 4], align: 'centre', place: 'centre', maxCur: 0.55 };

/* The classic layout: the current line large, with dimmed lines either side. */
function buildWindow(view, style) {
  const o = { ...WINDOW_DEFAULTS, ...(style.win || {}) };
  resetStage('window', o);
  const portrait = isPortrait();
  let before = o.before[portrait ? 1 : 0];
  let after = o.after[portrait ? 1 : 0];
  if (currentScale > 1.1) {           // large text: fewer neighbouring lines
    if (before >= 2) before--;
    if (after >= 2) after--;
  }
  const { lines, idx } = view;
  const frag = document.createDocumentFragment();
  let current = null;
  // idx is -1 before the first sung line: a dim note stands in for the current line.
  for (let i = idx - before; i <= idx + after; i++) {
    let el;
    if (i === idx) {
      el = idx >= 0 ? lineEl(lines[idx].text, 'current') : lineEl('♪', 'current idle');
      current = el;
    } else if (i >= 0 && i < lines.length) {
      el = lineEl(lines[i].text, 'context' + (Math.abs(i - idx) > 1 ? ' far' : ''));
    } else {
      el = lineEl(' ', 'context');
      el.style.visibility = 'hidden';   // keeps the current line in place at the start and end of a song
    }
    frag.appendChild(el);
  }
  stage.replaceChildren(frag);
  fitHeight(current, screenH() * o.maxCur);
  trimToFit(current);
  enter(current);
}

/* Solo: only the current line, as large as fits. */
function buildSolo(view) {
  resetStage('solo');
  const { lines, idx } = view;
  const el = idx >= 0 ? lineEl(lines[idx].text, 'current') : lineEl('♪', 'current idle');
  stage.replaceChildren(el);
  const H = screenH(), W = screenW();
  // Size sets how much of the screen the line may use (M: three quarters of the free height).
  const usable = H - 104;            // stage padding top and bottom
  fillFit(el, W * 0.9, usable * Math.min(1, 0.75 * currentScale), H * 0.3 * currentScale);
  enter(el);
}

/* Notebook: every line the same size, sitting on ruled lines drawn behind it. */
function buildNotebook(view, style) {
  const o = { before: [2, 3], after: [3, 4] };
  const H = screenH(), W = screenW();
  const portrait = isPortrait();
  const fit = parseFloat(getComputedStyle(root).getPropertyValue('--font-fit')) || 1;
  let size = Math.min(W * (portrait ? 0.066 : 0.05), H * (portrait ? 0.044 : 0.074)) * currentScale * fit;
  let before = o.before[portrait ? 1 : 0], after = o.after[portrait ? 1 : 0];
  if (currentScale > 1.1) { before--; after--; }
  let current, rule;
  for (let attempt = 0; attempt < 10; attempt++) {
    rule = Math.round(size * Math.max(1.34, parseFloat(getComputedStyle(root).getPropertyValue('--line-leading')) || 1.1));
    root.style.setProperty('--rule', rule + 'px');
    resetStage('notebook', { align: 'left' });
    stage.style.setProperty('--note-size', size + 'px');
    const frag = document.createDocumentFragment();
    const { lines, idx } = view;
    current = null;
    for (let i = Math.max(-1, idx - before); i <= Math.min(lines.length - 1, idx + after); i++) {
      if (i < 0 && i !== idx) continue;
      const el = i === idx
        ? (idx >= 0 ? lineEl(lines[idx].text, 'current') : lineEl('♪', 'current idle'))
        : lineEl(lines[i].text, 'context' + (Math.abs(i - idx) > 1 ? ' far' : ''));
      if (i === idx) current = el;
      frag.appendChild(el);
    }
    stage.replaceChildren(frag);
    // The current line alone may use at most 70% of the page; otherwise write smaller.
    if (current.getBoundingClientRect().height > (H - 2 * rule) * 0.7 && size > 16) { size *= 0.88; continue; }
    break;
  }
  trimToFit(current, H - 2 * rule);
  const contentH = [...stage.children].reduce((h, k) => h + k.getBoundingClientRect().height, 0);
  const rows = Math.round(contentH / rule);
  const pageRows = Math.floor(H / rule);
  // Start on a ruled line, with the block roughly centred and clear of the full-screen button.
  const topRow = Math.max(Math.ceil(76 / rule), Math.floor((pageRows - rows) / 2));
  stage.style.paddingTop = topRow * rule + 'px';
  stage.style.paddingBottom = '0px';
  enter(current);
}

const LAYOUTS = {
  window: buildWindow,
  solo: buildSolo,
  notebook: buildNotebook,
};

/* ---------- Song-clock animations ---------- */
// Effects that follow the song (Karaoke fill, typing, Flash words, the Credits roll) are Web
// Animations anchored to a song position (`origin`, in ms). Their start time on the page clock is
// worked out from the playback position, so pausing, seeking and the sync offset keep them in step,
// and an animation that has already finished is never restarted.
const timeline = {
  items: [], gen: -1, playing: null,
  clear() {
    for (const it of this.items) it.anim.cancel();
    this.items = []; this.gen = -1;
  },
  add(el, keyframes, timing, origin) {
    const anim = el.animate(keyframes, { fill: 'both', easing: 'linear', ...timing });
    anim.pause();
    this.items.push({ anim, origin });
    this.gen = -1;
    return anim;
  },
  sync() {
    if (this.gen === player.clockGen && this.playing === player.playing) return;
    const pos = positionMs();
    const now = performance.now();   // same clock as positionMs(); the frame time is stale after a slow rebuild
    for (const { anim, origin } of this.items) {
      const local = pos - origin;
      if (player.playing) anim.startTime = now - local;
      else { anim.pause(); anim.currentTime = local; }
    }
    this.gen = player.clockGen; this.playing = player.playing;
  },
};
// Timed effects only for synced lyrics, with motion allowed, once the first line has started.
const animated = (view) => view.synced && !reducedMotion.matches && view.idx >= 0 && !!view.lines[view.idx].text;
/* How long a line's effect may take: until the next line, at most 8 s (4 s for the last line). */
function lineWindow(lines, idx) {
  const start = lines[idx].t;
  const nextT = idx + 1 < lines.length ? lines[idx + 1].t : null;
  const end = nextT === null ? start + 4000 : Math.min(nextT, start + 8000);
  return { start, dur: Math.max(end - start, 1) };
}
/* Shrink until the text fits both the height and its own width (long words in inline blocks). */
function fitBox(el, maxH) {
  let size = parseFloat(getComputedStyle(el).fontSize);
  let guard = 0;
  while ((el.scrollHeight > maxH || el.scrollWidth > el.clientWidth + 1) && size > 14 && guard++ < 40) {
    size *= 0.92;
    el.style.fontSize = size + 'px';
  }
}
const textOf = (lines, i) => (i >= 0 && i < lines.length ? lines[i].text || '♪' : '');
function currentEl(view) {
  return view.idx >= 0 ? lineEl(view.lines[view.idx].text, 'current') : lineEl('♪', 'current idle');
}
function nextEl(view, cls = 'context') {
  const text = textOf(view.lines, view.idx + 1);
  const el = lineEl(text || ' ', cls);
  if (!text) el.style.visibility = 'hidden';
  return el;
}
function fontFit() { return parseFloat(getComputedStyle(root).getPropertyValue('--font-fit')) || 1; }

/* Karaoke: the current line fills from dim to amber, word by word, over the line's duration. */
function buildKaraoke(view) {
  resetStage('karaoke');
  const H = screenH();
  const cur = currentEl(view);
  const wipes = [];
  if (animated(view)) {
    const words = view.lines[view.idx].text.split(/\s+/).filter(Boolean);
    const total = words.reduce((n, w) => n + w.length + 1, 0);
    const { start, dur } = lineWindow(view.lines, view.idx);
    cur.textContent = '';
    let acc = 0;
    words.forEach((w, i) => {
      if (i) cur.appendChild(document.createTextNode(' '));
      const kw = document.createElement('span'); kw.className = 'kw';
      const base = document.createElement('span'); base.className = 'kw-base'; base.textContent = w;
      const mask = document.createElement('span'); mask.className = 'kw-mask'; mask.setAttribute('aria-hidden', 'true');
      const fill = document.createElement('span'); fill.className = 'kw-fill'; fill.textContent = w;
      mask.style.transform = 'translateX(-100%)'; fill.style.transform = 'translateX(100%)';
      mask.appendChild(fill); kw.append(base, mask); cur.appendChild(kw);
      // Longer words take longer: each word's share is its length (plus the space after it).
      const s = (dur * acc) / total; acc += w.length + 1;
      wipes.push([mask, fill, s, Math.max((dur * acc) / total - s, 1), start]);
    });
  }
  stage.append(cur, nextEl(view));
  fitBox(cur, H * 0.55);
  trimToFit(cur);
  for (const [mask, fill, delay, duration, origin] of wipes) {
    timeline.add(mask, [{ transform: 'translateX(-100%)' }, { transform: 'translateX(0)' }], { delay, duration }, origin);
    timeline.add(fill, [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], { delay, duration }, origin);
  }
  enter(cur);
}

/* Poster: capitals scaled to span the width, with one small next line. */
function buildPoster(view) {
  resetStage('poster');
  const H = screenH(), W = screenW();
  const cur = currentEl(view);
  const nxt = nextEl(view);
  stage.append(cur, nxt);
  fitHeight(nxt, H * 0.14);
  const usable = H - 104 - nxt.getBoundingClientRect().height - H * 0.024;
  fillFit(cur, W * 0.92, usable * Math.min(1, 0.82 * currentScale), H * 0.5 * currentScale);
  enter(cur);
}

/* Duo: current line on an ink panel, next line on a ground panel. */
function buildDuo(view) {
  resetStage('duo');
  const a = document.createElement('div'); a.className = 'duo-panel cur';
  const b = document.createElement('div'); b.className = 'duo-panel nxt';
  const cur = currentEl(view);
  const nextText = textOf(view.lines, view.idx + 1);
  const nxt = lineEl(nextText || '♪', 'next' + (nextText ? '' : ' idle'));
  a.appendChild(cur); b.appendChild(nxt);
  stage.append(a, b);
  const inner = (p) => {
    const r = p.getBoundingClientRect(), cs = getComputedStyle(p);
    return { w: r.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), h: r.height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) };
  };
  const ia = inner(a), ib = inner(b);
  const px = fillFit(cur, ia.w, ia.h * Math.min(1, 0.78 * currentScale), Math.min(ia.h, ia.w) * 0.42 * currentScale);
  fillFit(nxt, ib.w, ib.h * 0.7, Math.max(16, px * 0.78));
  enter(cur);
}

/* Reveal text one character at a time; returns the character spans. */
function typeOut(el, text, origin, duration) {
  el.textContent = '';
  const chars = [...text];
  const spans = chars.map((ch) => {
    const s = document.createElement('span');
    s.textContent = ch; s.style.opacity = '0';
    el.appendChild(s);
    return s;
  });
  const step = duration / Math.max(chars.length, 1);
  spans.forEach((s, i) => timeline.add(s, [{ opacity: 0 }, { opacity: 1 }], { delay: step * i, duration: 1 }, origin));
  return spans;
}
/* Typing speed: about 45 ms a character, finishing within 55% of the line's time. */
const typingTime = (chars, dur) => Math.max(250, Math.min(chars * 45, dur * 0.55));

/* Terminal: earlier lines scroll up; the current line types out with a block cursor. */
function buildTerminal(view) {
  resetStage('terminal', { align: 'left' });
  const H = screenH();
  const { lines, idx } = view;
  let before = isPortrait() ? 5 : 3;
  if (currentScale > 1.1) before--;
  for (let i = Math.max(0, idx - before); i < idx; i++) {
    stage.appendChild(lineEl('> ' + (lines[i].text || '♪'), 'context' + (idx - i > 2 ? ' far' : '')));
  }
  const cur = document.createElement('div');
  cur.className = 'line current term';
  const prompt = document.createElement('span'); prompt.className = 'prompt'; prompt.textContent = '> ';
  const txt = document.createElement('span');
  const cursor = document.createElement('span'); cursor.className = 'cursor'; cursor.setAttribute('aria-hidden', 'true');
  const text = idx >= 0 ? lines[idx].text || '♪' : '';
  txt.textContent = text;
  cur.append(prompt, txt, cursor);
  stage.appendChild(cur);
  fitBox(cur, H * 0.5);
  trimToFit(cur);
  // Cursor positions: after the prompt, then after each character in turn.
  const box = cur.getBoundingClientRect();
  const at = (r, right) => ({ x: (right ? r.right : r.left) - box.left, y: r.top - box.top, h: r.height });
  let spans = [];
  let T = 0, origin = 0;
  if (animated(view)) {
    const w = lineWindow(lines, idx);
    origin = w.start;
    T = typingTime([...text].length, w.dur);
    spans = typeOut(txt, text, origin, T);
  }
  const promptRect = at(prompt.getBoundingClientRect(), true);
  cursor.style.height = promptRect.h * 0.82 + 'px';
  const place = (p) => `translate(${p.x + 2}px, ${p.y + p.h * 0.09}px)`;
  if (spans.length) {
    const pts = [promptRect, ...spans.map((s) => at(s.getBoundingClientRect(), true))];
    const frames = pts.map((p, i) => ({ transform: place(p), offset: i / (pts.length - 1), easing: 'steps(1, end)' }));
    timeline.add(cursor, frames, { duration: T }, origin);
  } else {
    // Not typing: the cursor waits after the last character.
    const last = txt.getClientRects();
    const r = last.length ? at(last[last.length - 1], true) : promptRect;
    cursor.style.transform = place(r);
  }
  if (!reducedMotion.matches) {
    // A steady blink once typing has finished (or straight away when nothing is being typed).
    const blinkFrames = [{ opacity: 1 }, { opacity: 1, offset: 0.5 }, { opacity: 0, offset: 0.5 }, { opacity: 0 }];
    if (spans.length) timeline.add(cursor, blinkFrames, { delay: T, duration: 1060, iterations: Infinity, composite: 'replace' }, origin);
    else cursor.animate(blinkFrames, { duration: 1060, iterations: Infinity });
  }
}

/* Typewriter: a page fills line by line, each typed in turn; a full page starts again at the top. */
const twPages = { key: '', starts: [] };
function buildTypewriter(view) {
  resetStage('typewriter');
  const H = screenH(), W = screenW();
  const { lines, idx } = view;
  const size = (isPortrait() ? Math.min(W * 0.068, H * 0.042) : Math.min(W * 0.048, H * 0.066)) * currentScale * fontFit();
  stage.style.setProperty('--tw-size', size + 'px');
  const cs = getComputedStyle(stage);
  const pageH = H - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  const width = W - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const gap = parseFloat(cs.rowGap) || 0;
  // Work out the pages once per song, style, size and screen: which line starts each page.
  const key = [player.trackId, layoutGen, size, width, pageH].join('|');
  if (twPages.key !== key) {
    const m = document.createElement('div');
    m.className = 'tw-measure'; m.style.width = width + 'px';
    const els = lines.map((l) => { const e = lineEl(l.text, 'typed'); m.appendChild(e); return e; });
    stage.appendChild(m);
    const heights = els.map((e) => Math.min(e.getBoundingClientRect().height, pageH));
    m.remove();
    const starts = [0];
    let used = 0;
    heights.forEach((h, i) => {
      if (i > 0 && used + gap + h > pageH) { starts.push(i); used = h; } else used += (i > 0 && used > 0 ? gap : 0) + h;
    });
    twPages.key = key; twPages.starts = starts;
  }
  if (idx < 0) { stage.appendChild(lineEl('♪', 'current idle')); return; }
  let first = 0;
  for (const s of twPages.starts) if (s <= idx) first = s;
  let cur = null;
  for (let i = first; i <= idx; i++) {
    const el = lineEl(lines[i].text, i === idx ? 'current' : 'typed');
    stage.appendChild(el);
    if (i === idx) cur = el;
  }
  fitHeight(cur, pageH);
  if (animated(view) && lines[idx].text) {
    const w = lineWindow(lines, idx);
    typeOut(cur, lines[idx].text, w.start, Math.max(250, Math.min([...lines[idx].text].length * 55, w.dur * 0.6)));
  }
}

/* Spotlight and Credits: every line in one column, moved so the current line sits in place. */
const roll = { key: '', rows: [], el: null, centres: [], tops: [], heights: [] };
function buildRoll(view, sameBase, mode) {
  const H = screenH(), W = screenW();
  const { lines, idx } = view;
  const key = [mode, builtKeyFor(view)].join('|');
  if (!(sameBase && roll.key === key && roll.el && roll.el.isConnected)) {
    resetStage(mode);
    const portrait = isPortrait();
    const size = (mode === 'spotlight'
      ? (portrait ? Math.min(W * 0.074, H * 0.046) : Math.min(W * 0.056, H * 0.076))
      : (portrait ? Math.min(W * 0.066, H * 0.04) : Math.min(W * 0.048, H * 0.066))) * currentScale * fontFit();
    const el = document.createElement('div');
    el.className = 'roll';
    el.style.setProperty('--roll-size', size + 'px');
    el.style.setProperty('--roll-gap', (mode === 'spotlight' ? 2.8 : 3.4) * H / 100 + 'px');
    // Row 0 is a note standing for the time before the first line.
    const rows = [lineEl('♪', 'intro'), ...lines.map((l) => lineEl(l.text, ''))];
    rows.forEach((r) => el.appendChild(r));
    stage.appendChild(el);
    rows.forEach((r) => { if (r.getBoundingClientRect().height > H * 0.5) fitHeight(r, H * 0.5); });
    roll.key = key; roll.el = el; roll.rows = rows;
    roll.tops = rows.map((r) => r.offsetTop);
    roll.heights = rows.map((r) => r.offsetHeight);
    roll.centres = rows.map((r, i) => roll.tops[i] + roll.heights[i] / 2);
    if (mode === 'credits' && view.synced && !reducedMotion.matches) {
      // One continuous roll for the whole song: each line crosses the middle at its timestamp.
      const mid = H / 2, top = Math.max(84, H * 0.16);   // while current, a line stays below the top fade (16vh)
      const pts = [[0, mid - roll.centres[0]]];
      lines.forEach((l, i) => {
        let t = Math.max(l.t, pts[pts.length - 1][0]);
        // A tall line would otherwise end its time partly off the top: hold its top at `top` until the next
        // line starts, then catch up quickly (that next line reaches the middle up to 0.45 s late).
        const hold = top - roll.tops[i];
        if (mid - roll.centres[i + 1] < hold) {
          pts.push([t, hold]);
          const nextT = i + 1 < lines.length ? lines[i + 1].t : t + 4000;
          t += Math.max(1, Math.min(450, (nextT - t) * 0.3));
        }
        pts.push([t, mid - roll.centres[i + 1]]);
      });
      const lastT = pts[pts.length - 1][0] + 6000;
      pts.push([lastT, pts[pts.length - 1][1] - H * 0.5]);
      const D = Math.max(lastT, 1);
      const frames = pts.map(([t, y]) => ({ transform: `translate3d(0, ${y}px, 0)`, offset: t / D }));
      timeline.add(el, frames, { duration: D }, 0);
    }
  }
  const row = idx + 1;   // the intro note is row 0
  roll.rows.forEach((r, i) => {
    r.classList.toggle('current', i === row);
    if (mode === 'spotlight') {
      r.classList.toggle('sung', i < row);
      r.classList.toggle('out', i < row - 2 || i > row + 4);   // 5-7 lines in view
    }
  });
  if (mode === 'spotlight') {
    // The current line's top sits about 40% down, moved up if the line is too tall to fit below.
    const anchor = Math.max(84, Math.min(H * 0.4, H - 24 - roll.heights[row]));
    roll.el.style.transform = `translate3d(0, ${anchor - roll.tops[row]}px, 0)`;
  } else if (!(view.synced && !reducedMotion.matches)) {
    // Credits without timing or motion: step so the current line is in the middle.
    roll.el.style.transform = `translate3d(0, ${H / 2 - roll.centres[row]}px, 0)`;
  }
}
const builtKeyFor = () => [player.trackId, player.lyrics.kind, layoutGen, currentStyle].join('|');

/* Flash: one word of the current line at a time (small groups when words come faster than 4 a second). */
function buildFlash(view, mode = 'flash') {
  resetStage(mode);
  const H = screenH();
  const { lines, idx } = view;
  const box = document.createElement('div');
  box.className = 'line current flash-box' + (idx < 0 ? ' idle' : '');
  if (idx >= 0 && MARKS.test(lines[idx].text)) box.classList.add('marks');
  const caption = lineEl(idx >= 0 ? lines[idx].text : textOf(lines, 0), 'context flash-caption');
  stage.append(box, caption);
  if (caption.textContent.trim()) {
    box.style.bottom = (H - caption.getBoundingClientRect().top + H * 0.03) + 'px';
  }
  const boxR = box.getBoundingClientRect();
  const maxPx = H * 0.36 * currentScale;
  const make = (text) => {
    const w = document.createElement('div');
    w.className = 'flash-word'; w.textContent = text;
    box.appendChild(w);
    fillFit(w, boxR.width, boxR.height, maxPx);
    return w;
  };
  if (!animated(view)) {
    box.classList.add('whole');
    make(idx >= 0 ? lines[idx].text || '♪' : '♪');
    if (idx >= 0) caption.style.visibility = 'hidden';
    return;
  }
  const words = lines[idx].text.split(/\s+/).filter(Boolean);
  const { start, dur } = lineWindow(lines, idx);
  const per = Math.ceil(words.length / Math.max(1, Math.floor(dur / 250)));
  const groups = [];
  for (let i = 0; i < words.length; i += per) groups.push(words.slice(i, i + per).join(' '));
  const slice = dur / groups.length;
  const fade = Math.min(70, slice / 4);
  // The words are the effect; the caption under them carries the line for screen readers.
  box.setAttribute('aria-hidden', 'true');
  groups.forEach((g, k) => {
    const w = make(g);
    w.style.opacity = '0';
    const a = k * slice, b = (k + 1) * slice, last = k === groups.length - 1;
    // Punch: each word lands from large with a small overshoot; Flash: a quick fade and settle.
    // A word that already fills the box starts less large, so no frame spills off the box (and screen).
    const pin = Math.min(180, slice * 0.45);
    let big = 1.4;
    if (mode === 'punch') { const t = textBox(w); big = Math.max(1, Math.min(1.4, boxR.width / (t.right - t.left), boxR.height / (t.bottom - t.top))); }
    // [ms from the line's start, opacity, scale, easing]; each word's animation ends at its last change,
    // so nothing is still running when the line is done.
    const at = mode === 'punch'
      ? [[0, 0, big], [a, 0, big, 'cubic-bezier(0.2, 0.8, 0.3, 1)'], [a + pin, 1, 0.95], [a + pin * 1.4, 1, 1]]
      : [[0, 0, 0.94], [a, 0, 0.94], [a + fade, 1, 1]];
    if (!last) at.push([b - fade, 1, 1], [b, 0, 1]);
    const end = at[at.length - 1][0];
    const frames = at.map(([t, o, sc, easing]) => ({ opacity: o, transform: `scale(${sc})`, offset: t / end, ...(easing ? { easing } : {}) }));
    timeline.add(w, frames, { duration: end }, start);
  });
}

/* Chat: each line arrives as a message bubble; older ones move up and leave at the top. */
const chat = { idx: null, key: '' };
function bubbleEl(text, current) {
  const b = lineEl(text, 'bubble' + (current ? ' current' : ''));
  return b;
}
function typingBubble() {
  const b = document.createElement('div');
  b.className = 'line bubble typing-bubble current idle';
  const t = document.createElement('span'); t.className = 'typing';
  for (let i = 0; i < 3; i++) t.appendChild(document.createElement('i'));
  b.appendChild(t);
  return b;
}
function buildChat(view, sameBase) {
  const H = screenH(), W = screenW();
  const { lines, idx } = view;
  const key = builtKeyFor(view);
  let thread = stage.querySelector('.thread');
  const size = (isPortrait() ? Math.min(W * 0.064, H * 0.039) : Math.min(W * 0.043, H * 0.06)) * currentScale * fontFit();
  const fitBubble = (b) => fitHeight(b, H * 0.55);
  const topLimit = 84;
  if (sameBase && chat.key === key && thread && thread.isConnected && idx === chat.idx + 1 && idx >= 0) {
    const old = [...thread.children];
    const before = old.map((b) => b.getBoundingClientRect().top);
    old.forEach((b) => b.classList.remove('current'));
    old.filter((b) => b.classList.contains('typing-bubble')).forEach((b) => b.remove());
    const kept = old.filter((b) => b.isConnected);
    const nb = bubbleEl(lines[idx].text, true);
    thread.appendChild(nb);
    fitBubble(nb);
    const after = kept.map((b) => b.getBoundingClientRect().top);
    if (!reducedMotion.matches) {
      kept.forEach((b, i) => {
        const dy = before[old.indexOf(b)] - after[i];
        if (dy) b.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 340, easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)' });
      });
      nb.animate([{ opacity: 0, transform: 'translateY(18px) scale(0.96)' }, { opacity: 1, transform: 'none' }], { duration: 300, easing: 'ease-out' });
    }
    // Bubbles pushed past the top fade away and are removed.
    kept.forEach((b, i) => {
      if (after[i] < topLimit) {
        if (reducedMotion.matches) b.remove();
        else b.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, fill: 'forwards' }).finished.then(() => b.remove()).catch(() => {});
      }
    });
  } else {
    resetStage('chat');
    stage.style.setProperty('--chat-size', size + 'px');
    thread = document.createElement('div');
    thread.className = 'thread';
    stage.appendChild(thread);
    if (idx < 0) thread.appendChild(typingBubble());
    else {
      for (let i = Math.max(0, idx - 7); i <= idx; i++) {
        const b = bubbleEl(lines[i].text, i === idx);
        thread.appendChild(b);
        if (i === idx) fitBubble(b);
      }
      while (thread.children.length > 1 && thread.firstElementChild.getBoundingClientRect().top < topLimit) thread.firstElementChild.remove();
      enter(thread.lastElementChild);
    }
  }
  chat.idx = idx; chat.key = key;
}

Object.assign(LAYOUTS, {
  karaoke: buildKaraoke,
  poster: buildPoster,
  duo: buildDuo,
  terminal: buildTerminal,
  typewriter: buildTypewriter,
  spotlight: (view, style, sameBase) => buildRoll(view, sameBase, 'spotlight'),
  credits: (view, style, sameBase) => buildRoll(view, sameBase, 'credits'),
  flash: buildFlash,
  chat: (view, style, sameBase) => buildChat(view, sameBase),
});

/* ---------- Bold layouts: Stack, Colour block, Highlighter, Focus (Punch is buildFlash) ---------- */

/* Stack: the line in rows of a word or two, each row scaled to the full width. */
function stackRows(words, R) {
  // Contiguous rows of about equal length in characters.
  const total = words.reduce((n, w) => n + w.length + 1, 0), target = total / R;
  const rows = [];
  let row = [], len = 0;
  words.forEach((w, i) => {
    const left = words.length - i, slots = R - rows.length;
    if (row.length && (len + w.length / 2 > target || left < slots) && rows.length < R - 1) { rows.push(row); row = []; len = 0; }
    row.push(w); len += w.length + 1;
  });
  if (row.length) rows.push(row);
  return rows;
}
function buildStack(view) {
  resetStage('stack');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  el.classList.add('stack');
  const words = el.textContent.split(/\s+/).filter(Boolean);
  el.textContent = '';
  stage.replaceChildren(el);
  const maxW = W * 0.86, availH = (H - 104) * Math.min(1, 0.8 * currentScale), cap = H * 0.36 * currentScale;
  const probe = document.createElement('span');
  probe.className = 'srow-probe';
  el.appendChild(probe);
  const widths = new Map();
  const widthOf = (t) => { if (!widths.has(t)) { probe.textContent = t; widths.set(t, probe.getBoundingClientRect().width || 1); } return widths.get(t); };
  let best = null;
  for (let R = 1; R <= Math.min(words.length, 18); R++) {
    const rows = stackRows(words, R).map((r) => r.join(' '));
    const sizes = rows.map((t) => Math.min(cap, (maxW / widthOf(t)) * 100));
    const h = sizes.reduce((a, b) => a + b * 1.1, 0);
    const shrink = Math.min(1, availH / h);
    const score = Math.min(...sizes) * shrink;          // the smallest row, after fitting the height
    if (!best || score > best.score + 0.5) best = { rows, sizes, shrink, score };
  }
  probe.remove();
  best.rows.forEach((t, i) => {
    const r = document.createElement('div');
    r.className = 'srow';
    r.textContent = t + ' ';
    r.style.fontSize = best.sizes[i] * best.shrink + 'px';
    el.appendChild(r);
  });
  // Fonts with optical sizing (Bricolage, Fraunces, Inter) are relatively wider when smaller, so the
  // probe's estimate is checked against the real rows: too-wide rows shrink, then the whole stack
  // shrinks if its letters (tall line boxes in fonts such as Poppins) run past the height allowed.
  const rows = [...el.children];
  const size = (r, k) => { r.style.fontSize = parseFloat(r.style.fontSize) * k + 'px'; };
  for (let pass = 0; pass < 3; pass++) {
    const ws = rows.map((r) => { const t = textBox(r); return t.right - t.left; });
    rows.forEach((r, i) => { if (ws[i] > maxW + 0.5) size(r, (maxW - 1) / ws[i]); });
  }
  for (let pass = 0; pass < 2; pass++) {
    const t = textBox(el), h = t.bottom - t.top;
    if (h <= availH + 0.5) break;
    rows.forEach((r) => size(r, availH / h));
  }
  // The stack is centred, so a full-height one can put the end of its top row under the full-screen
  // button (portrait, large text): shrink it about its centre until the top row clears the button.
  const fsr = $('btnFs').getBoundingClientRect();
  for (let pass = 0; pass < 3 && fsr.width > 0; pass++) {
    const top = textBox(rows[0]);
    if (top.right <= fsr.left - 4 || top.top >= fsr.bottom + 4) break;
    const all = textBox(el), c = (all.top + all.bottom) / 2;
    rows.forEach((r) => size(r, Math.max(0.5, Math.min(0.99, (c - fsr.bottom - 6) / (c - all.top)))));
  }
  const fx = lineFx(view);
  if (!fx) return;
  const anim = Math.min(300, fx.dur * 0.4);
  const step = best.rows.length > 1 ? Math.max(0, Math.min(70, (Math.min(fx.dur * 0.5, 900) - anim) / (best.rows.length - 1))) : 0;
  rows.forEach((r, i) => timeline.add(r, [
    { opacity: 0, transform: `translateX(${i % 2 ? 8 : -8}%)` },
    { opacity: 1, transform: 'translateX(0)' },
  ], { delay: step * i, duration: anim, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' }, fx.start));
}

/* Colour block: the line on a full-screen colour that changes with the lines, never more than once a second. */
const BLOCKS = [
  { bg: '#EDB183', fg: '#0D0B0A' },
  { bg: '#1E555C', fg: '#FBFBFA' },
  { bg: '#D4636E', fg: '#0D0B0A' },
  { bg: '#0D0B0A', fg: '#EDB183' },
  { bg: '#FBFBFA', fg: '#1E555C' },
];
function blockIndex(lines, idx) {
  let n = 0, last = -Infinity;
  for (let i = 0; i <= idx; i++) if (lines[i].t - last >= 1000) { n++; last = lines[i].t; }
  return n % BLOCKS.length;
}
function buildBlock(view) {
  resetStage('block');
  const H = screenH(), W = screenW();
  const k = view.idx >= 0 ? blockIndex(view.lines, view.idx) : 0;
  const was = view.idx > 0 ? blockIndex(view.lines, view.idx - 1) : k;
  const fx = lineFx(view);
  const block = (i) => { const b = document.createElement('div'); b.className = 'cblock'; b.style.background = BLOCKS[i].bg; b.setAttribute('aria-hidden', 'true'); return b; };
  const over = block(k);
  const el = currentEl(view);
  el.style.color = BLOCKS[k].fg;
  if (el.classList.contains('idle')) el.style.opacity = '0.6';   // before the first line
  if (fx && was !== k) stage.append(block(was));
  stage.append(over, el);
  stage.dataset.block = String(k);
  root.style.setProperty('--fs-fg', BLOCKS[k].fg);
  fillFit(el, W * 0.9, (H - 104) * Math.min(1, 0.75 * currentScale), H * 0.3 * currentScale);
  if (fx && was !== k) {
    // the new colour wipes up from the bottom
    timeline.add(over, [{ clipPath: 'inset(100% 0 0 0)' }, { clipPath: 'inset(0% 0 0 0)' }], { duration: fx.ms(320), easing: 'cubic-bezier(0.3, 0.7, 0.2, 1)' }, fx.start);
  }
  if (fx) timeline.add(el, [{ opacity: 0, transform: 'translateY(0.15em)' }, { opacity: 1, transform: 'none' }], { duration: fx.ms(260), delay: Math.min(120, fx.dur * 0.2), easing: 'ease-out' }, fx.start);
}

/* Highlighter: ink on paper; a marker band sweeps in behind the line as it starts. */
function buildHighlighter(view) {
  resetStage('highlighter');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  const text = el.textContent;
  el.textContent = '';
  const mark = document.createElement('span');
  mark.className = 'mark'; mark.textContent = text;
  el.appendChild(mark);
  stage.replaceChildren(el);
  fillFit(el, W * 0.86, (H - 104) * Math.min(1, 0.72 * currentScale), H * 0.28 * currentScale);
  const fx = lineFx(view);
  if (fx) timeline.add(mark, [{ backgroundSize: '0% 100%' }, { backgroundSize: '100% 100%' }], { duration: fx.ms(Math.min(650, fx.dur * 0.5)), easing: 'cubic-bezier(0.4, 0, 0.3, 1)' }, fx.start);
}

/* Focus: the whole line large; each word lights up in turn (by its share of the line) and stays sung. */
function buildFocus(view) {
  resetStage('focus');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  const words = el.textContent.split(/\s+/).filter(Boolean);
  el.textContent = '';
  const spans = words.map((w, i) => {
    if (i) el.appendChild(document.createTextNode(' '));
    const s = document.createElement('span');
    s.className = 'fw'; s.textContent = w;
    el.appendChild(s);
    return s;
  });
  stage.replaceChildren(el);
  fillFit(el, W * 0.9, (H - 104) * Math.min(1, 0.75 * currentScale), H * 0.3 * currentScale);
  const fx = lineFx(view);
  if (!fx) return;
  const cs = getComputedStyle(root);
  const lit = cs.getPropertyValue('--lit').trim() || '#EDB183', unlit = cs.getPropertyValue('--unlit').trim() || '#7E7C7B';
  const sung = cs.getPropertyValue('--cur').trim() || '#FBFBFA';
  // Words light by their share of the first 85% of the line; the animations end there, so the line is
  // still (last word lit, the rest sung) for the rest of its time.
  const total = words.reduce((n, w) => n + w.length + 1, 0), span = 0.85;
  let acc = 0;
  spans.forEach((s, k) => {
    const on = acc / total;
    acc += s.textContent.length + 1;
    const last = k === spans.length - 1, off = Math.min(1, acc / total);
    const frames = [];
    if (on > 0) frames.push({ color: unlit, offset: 0 }, { color: unlit, offset: on });
    frames.push({ color: lit, offset: Math.min(1, on + 0.0001) });
    if (!last) frames.push({ color: lit, offset: off }, { color: sung, offset: Math.min(1, off + 0.0001) }, { color: sung, offset: 1 });
    else frames.push({ color: lit, offset: 1 });
    timeline.add(s, frames, { duration: fx.ms(fx.dur * span) }, fx.start);
  });
}

/* ---------- Playful layouts: Sticker, Comic, Bounce, Flipboard, Label maker, Echo, Sticky notes ---------- */
// Each new line gets one short entrance effect, anchored to the line's start on the song clock, so pause,
// seek and the sync buttons keep it in step and it never runs past its own line. With reduced motion, or
// lyrics without timings, the line is simply shown.
function lineFx(view) {
  if (!animated(view)) return null;
  const { start, dur } = lineWindow(view.lines, view.idx);
  return { start, dur, ms: (want) => Math.max(1, Math.min(want, dur)) };
}
const lineText = (view) => (view.idx >= 0 ? view.lines[view.idx].text || '♪' : '♪');
/* Where the text is drawn (glyph boxes, after any tilt or offset). */
function textBox(el) {
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return el.getBoundingClientRect();
  return {
    left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)),
    top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)),
  };
}
/* Keep a tilted or decorated line, with `padEm` of decoration round it, on screen and clear of the
   full-screen button, writing it smaller if needed. */
function keepClear(el, padEm, sizeEl = el) {
  const fs = $('btnFs').getBoundingClientRect();
  const W = screenW(), H = screenH();
  for (let i = 0; i < 40; i++) {
    const px = parseFloat(getComputedStyle(sizeEl).fontSize);
    const pad = padEm * px, r = textBox(el);
    const under = fs.width > 0 && r.right + pad > fs.left - 6 && r.top - pad < fs.bottom + 6;
    if (r.left - pad >= 6 && r.right + pad <= W - 6 && r.top - pad >= 6 && r.bottom + pad <= H - 6 && !under) return;
    if (px <= 12) return;
    sizeEl.style.fontSize = px * 0.95 + 'px';
  }
}

/* Sticker: one line as a die-cut sticker, tilted left and right in turn, slapped on with a small overshoot. */
function buildSticker(view) {
  resetStage('sticker');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  const n = Math.max(view.idx, 0);
  el.style.rotate = (n % 2 ? 1 : -1) * (2.2 + (n % 3) * 0.7) + 'deg';
  stage.replaceChildren(el);
  fillFit(el, W * 0.82, (H - 104) * Math.min(1, 0.7 * currentScale), H * 0.3 * currentScale);
  keepClear(el, 0.26);
  const fx = lineFx(view);
  if (fx) {
    timeline.add(el, [
      { opacity: 0, transform: 'scale(1.32)', easing: 'cubic-bezier(0.3, 0, 0.7, 1)' },
      { opacity: 1, transform: 'scale(0.95)', offset: 0.62, easing: 'cubic-bezier(0.2, 0.6, 0.4, 1)' },
      { opacity: 1, transform: 'scale(1)' },
    ], { duration: fx.ms(380) }, fx.start);
  }
}

/* Comic: the line in a speech balloon (an ellipse round the text, with a tail), the next line in a caption. */
const SVG_NS = 'http://www.w3.org/2000/svg';
function buildComic(view) {
  resetStage('comic');
  const H = screenH(), W = screenW();
  const art = document.createElement('div'); art.className = 'comic-art';
  const balloon = document.createElement('div'); balloon.className = 'balloon';
  const cur = currentEl(view);
  balloon.appendChild(cur); art.appendChild(balloon);
  const nextText = textOf(view.lines, view.idx + 1);
  const cap = document.createElement('div'); cap.className = 'caption';
  const nxt = lineEl(nextText || ' ', 'context');
  cap.appendChild(nxt);
  if (!nextText) cap.hidden = true;
  stage.append(art, cap);
  fitHeight(nxt, H * 0.1);
  const bw = Math.max(3, Math.min(7, Math.min(W, H) * 0.006));
  const tailH = H * 0.075;
  const top = 80;
  const bottom = (nextText ? cap.getBoundingClientRect().top - H * 0.025 : H - 20) - tailH;
  const availW = W * 0.9, availH = (bottom - top) * Math.min(1, 0.9 * currentScale);
  // The text uses the middle of the balloon, so an ellipse drawn round it clears every corner of the text.
  const K = 1.47;
  balloon.style.setProperty('--bw', bw + 'px');
  fillFit(cur, availW / K - 2 * bw, availH / K - 2 * bw, H * 0.26 * currentScale);
  const t = textBox(cur);
  const tw = t.right - t.left, th = t.bottom - t.top;
  const BW = Math.min(availW, Math.max(tw * K + 2 * bw, (th * K + 2 * bw) * 1.25));
  const BH = Math.min(availH, Math.max(th * K + 2 * bw, BW * 0.36));
  const cx = W / 2, cy = top + (bottom - top) / 2;
  Object.assign(balloon.style, { width: BW + 'px', height: BH + 'px', left: cx - BW / 2 + 'px', top: cy - BH / 2 + 'px' });
  // Tail: drawn over the balloon so it joins without a line; its white covers the border where it meets.
  const a = BW / 2, b = BH / 2;
  const edgeY = (x) => cy + b * Math.sqrt(Math.max(0, 1 - ((x - cx) / a) ** 2));
  const x1 = cx - a * 0.46, x2 = cx - a * 0.16;
  const tip = { x: Math.max(W * 0.04, cx - a * 0.7), y: cy + b + tailH * 0.92 };
  const y1 = edgeY(x1) - bw / 2, y2 = edgeY(x2) - bw / 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'tail'); svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', W); svg.setAttribute('height', H); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const fill = document.createElementNS(SVG_NS, 'path');
  fill.setAttribute('d', `M${x1} ${y1 - bw} L${tip.x} ${tip.y} L${x2} ${y2 - bw} Z`);
  fill.setAttribute('fill', '#FBFBFA');
  const edge = document.createElementNS(SVG_NS, 'path');
  edge.setAttribute('d', `M${x1} ${y1} L${tip.x} ${tip.y} L${x2} ${y2}`);
  edge.setAttribute('fill', 'none'); edge.setAttribute('stroke', '#0D0B0A');
  edge.setAttribute('stroke-width', bw); edge.setAttribute('stroke-linejoin', 'round');
  svg.append(fill, edge);
  art.appendChild(svg);
  art.style.transformOrigin = `${tip.x}px ${tip.y}px`;
  const fx = lineFx(view);
  if (fx) {
    timeline.add(art, [
      { opacity: 0, transform: 'scale(0.25)', easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)' },
      { opacity: 1, transform: 'scale(1.05)', offset: 0.7, easing: 'ease-in-out' },
      { opacity: 1, transform: 'scale(1)' },
    ], { duration: fx.ms(340) }, fx.start);
  }
}

/* Bounce: the line sized to fill; its words drop in one at a time and stay. */
function buildBounce(view) {
  resetStage('bounce');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  const words = el.textContent.split(/\s+/).filter(Boolean);
  el.textContent = '';
  const spans = words.map((w, i) => {
    if (i) el.appendChild(document.createTextNode(' '));
    const s = document.createElement('span');
    s.className = 'bw'; s.dataset.c = String(i % 3); s.textContent = w;
    el.appendChild(s);
    return s;
  });
  stage.replaceChildren(el);
  fillFit(el, W * 0.9, (H - 104) * Math.min(1, 0.72 * currentScale), H * 0.3 * currentScale);
  const fx = lineFx(view);
  if (!fx) return;
  // Each word lands at its share of the line (longer words take longer); the last lands well before the end.
  const anim = Math.min(420, Math.max(fx.dur * 0.3, Math.min(120, fx.dur)));
  const spread = Math.max(0, Math.min(fx.dur * 0.7, fx.dur - anim));
  const total = words.reduce((n, w) => n + w.length + 1, 0);
  let acc = 0;
  spans.forEach((s) => {
    const delay = (spread * acc) / total;
    acc += s.textContent.length + 1;
    timeline.add(s, [
      { opacity: 0, transform: 'translateY(-0.75em)', easing: 'cubic-bezier(0.5, 0, 1, 0.6)' },
      { opacity: 1, transform: 'translateY(0)', offset: 0.5, easing: 'cubic-bezier(0, 0.4, 0.5, 1)' },
      { opacity: 1, transform: 'translateY(-0.17em)', offset: 0.74, easing: 'cubic-bezier(0.5, 0, 1, 0.6)' },
      { opacity: 1, transform: 'translateY(0)' },
    ], { delay, duration: anim }, fx.start);
  });
}

/* Flipboard: a split-flap board in capitals, one character per cell, flipping left to right. */
const flipCanvas = document.createElement('canvas').getContext('2d');
function flipMetrics(el, chars) {
  const cs = getComputedStyle(el);
  flipCanvas.font = `${cs.fontWeight} 100px ${cs.fontFamily}`;
  let w = 0, asc = 0, desc = 0;
  for (const ch of new Set(chars)) {
    if (!ch.trim()) continue;
    const m = flipCanvas.measureText(ch);
    w = Math.max(w, m.width, m.actualBoundingBoxLeft + m.actualBoundingBoxRight);
    asc = Math.max(asc, m.actualBoundingBoxAscent); desc = Math.max(desc, m.actualBoundingBoxDescent);
  }
  const f = flipCanvas.measureText('H');
  // Cell width: the widest character plus a margin. Height: every glyph, accents included, plus a margin.
  return {
    kw: Math.max(w, 30) / 100 + 0.16, kh: Math.max((asc + desc) / 100, 0.75) + 0.3,
    asc: asc / 100, desc: desc / 100, fa: f.fontBoundingBoxAscent / 100, fd: f.fontBoundingBoxDescent / 100,
  };
}
/* Rows of at most `cols` characters, keeping words whole where they fit. */
function flipRows(text, cols) {
  const rows = [];
  let row = [], broke = false;
  for (let w of text.split(' ').filter(Boolean).map((x) => [...x])) {
    while (w.length > cols) {
      if (row.length) { rows.push(row); row = []; }
      rows.push(w.slice(0, cols)); w = w.slice(cols); broke = true;
    }
    if (!w.length) continue;
    if (!row.length) row = w;
    else if (row.length + 1 + w.length <= cols) row = [...row, ' ', ...w];
    else { rows.push(row); row = w; }
  }
  if (row.length) rows.push(row);
  return { rows: rows.length ? rows : [[' ']], broke };
}
function fillBoard(board, rows, cols, px, M, centre) {
  const pad = 0.32, g = 0.1 * M.kw + 0.03;
  board.style.fontSize = px + 'px';
  board.style.setProperty('--cols', cols);
  board.style.setProperty('--cw', M.kw + 'em'); board.style.setProperty('--ch', M.kh + 'em');
  board.style.setProperty('--g', g + 'em'); board.style.setProperty('--rg', g * 1.3 + 'em');
  board.style.setProperty('--pad', pad + 'em');
  // Centre the glyphs' ink (capitals, accents and descenders) in each cell.
  const base = (M.kh - (M.fa + M.fd)) / 2 + M.fa;
  board.style.setProperty('--shift', (M.kh / 2 - (base + (M.desc - M.asc) / 2)) + 'em');
  const cells = [];
  const frag = document.createDocumentFragment();
  rows.forEach((row, r) => {
    const off = centre ? Math.floor((cols - row.length) / 2) : 0;
    for (let c = 0; c < cols; c++) {
      const ch = row[c - off] ?? ' ';
      const cell = document.createElement('span');
      cell.className = 'cell'; cell.setAttribute('aria-hidden', 'true');
      let glyph = null;
      if (ch.trim()) {
        glyph = document.createElement('span');
        glyph.className = 'ch'; glyph.textContent = ch;
        cell.appendChild(glyph);
      }
      frag.appendChild(cell);
      cells.push({ glyph, r, c });
    }
  });
  board.appendChild(frag);
  return { cells, wU: cols * M.kw + (cols - 1) * g + 2 * pad, hU: rows.length * M.kh + (rows.length - 1) * g * 1.3 + 2 * pad };
}
function buildFlipboard(view) {
  resetStage('flipboard');
  const H = screenH(), W = screenW();
  const text = lineText(view);
  const board = currentEl(view);
  board.classList.add('board');
  board.textContent = '';
  const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = text;   // read once, as words
  board.appendChild(sr);
  stage.replaceChildren(board);
  const upper = getComputedStyle(board).textTransform === 'uppercase';
  const shown = (t) => (upper ? t.toLocaleUpperCase('es') : t);
  const prevText = view.idx > 0 ? view.lines[view.idx - 1].text || '♪' : '';
  const M = flipMetrics(board, [...shown(text + prevText)]);
  const g = 0.1 * M.kw + 0.03, pad = 0.32;
  const availW = W * 0.92, availH = (H - 84 - 24) * Math.min(1, 0.84 * currentScale);
  const maxPx = H * 0.24 * currentScale;
  const size = (cols, n) => Math.min(availW / (cols * M.kw + (cols - 1) * g + 2 * pad), availH / (n * M.kh + (n - 1) * g * 1.3 + 2 * pad), maxPx);
  let best;
  if (text.trim() === '♪') best = { cols: 7, rows: [['♪']], px: size(7, 1), centre: true };
  else {
    // Words stay whole unless that would make the board too small to read; at equal size, fewer rows.
    const chars = [...shown(text)].length;
    let whole = null, split = null;
    for (let cols = 1; cols <= Math.max(1, chars); cols++) {
      const { rows, broke } = flipRows(shown(text), cols);
      const used = Math.max(...rows.map((r) => r.length));
      const px = size(used, rows.length);
      const score = px - rows.length * 0.01;
      const cand = { cols: used, rows, px, score };
      if (broke) { if (!split || score > split.score) split = cand; }
      else if (!whole || score > whole.score) whole = cand;
    }
    best = whole && (whole.px >= Math.max(22, H * 0.03) || !split) ? whole : split;
  }
  const { cells, hU, wU } = fillBoard(board, best.rows, best.cols, best.px, M, best.centre);
  // The line before stays on a dimmed row above, when there is room.
  if (prevText) {
    const pPx = Math.max(12, best.px * 0.36);
    const cols = Math.max(1, Math.floor(((wU * best.px) / pPx - 2 * pad + g) / (M.kw + g)));
    let chars = [...shown(prevText)];
    if (chars.length > cols) {
      chars = chars.slice(0, Math.max(1, cols - 1));
      const sp = chars.lastIndexOf(' ');
      if (sp > cols * 0.5) chars = chars.slice(0, sp);
      chars.push('…');
    }
    const gap = best.px * 0.3;
    const prevH = (M.kh + 2 * pad) * pPx;
    if (prevH + gap + hU * best.px <= (H - 84 - 24) * Math.min(1, 0.92 * currentScale)) {
      const prev = lineEl('', 'context board prev');
      prev.textContent = '';
      const psr = document.createElement('span'); psr.className = 'sr'; psr.textContent = prevText;
      prev.appendChild(psr);
      prev.style.setProperty('--prev-gap', gap + 'px');
      fillBoard(prev, [chars], cols, pPx, M, false);
      stage.insertBefore(prev, board);
    }
  }
  const fx = lineFx(view);
  if (!fx) return;
  const flip = Math.min(240, fx.dur * 0.3);
  const spread = Math.max(0, Math.min(800, fx.dur * 0.55, fx.dur - flip));
  const R = best.rows.length;
  for (const { glyph, r, c } of cells) {
    if (!glyph) continue;
    const delay = spread * 0.9 * (best.cols > 1 ? c / (best.cols - 1) : 0) + spread * 0.1 * (R > 1 ? r / (R - 1) : 0);
    timeline.add(glyph, [
      { transform: 'rotateX(-90deg)', opacity: 0 },
      { transform: 'rotateX(-90deg)', opacity: 1, offset: 0.01 },
      { transform: 'rotateX(14deg)', offset: 0.72 },
      { transform: 'rotateX(0deg)' },
    ], { delay, duration: flip }, fx.start);
  }
}

/* Label maker: each word on its own strip of embossed tape, a degree or two off straight. */
const TAPE_TILT = [-1.6, 1.1, -0.7, 1.8, -1.2, 0.8, -1.9, 1.4];
function buildLabel(view) {
  resetStage('labelmaker');
  const H = screenH(), W = screenW();
  const el = currentEl(view);
  el.classList.add('tapes');
  const words = el.textContent.split(/\s+/).filter(Boolean);
  el.textContent = '';
  const first = Math.max(view.idx, 0) * 3;
  const tapes = words.map((w, i) => {
    if (i) el.appendChild(document.createTextNode(' '));
    const t = document.createElement('span');
    t.className = 'tape'; t.textContent = w;
    t.style.rotate = TAPE_TILT[(first + i) % TAPE_TILT.length] + 'deg';
    el.appendChild(t);
    return t;
  });
  stage.replaceChildren(el);
  fillFit(el, W * 0.88, (H - 104) * Math.min(1, 0.7 * currentScale), H * 0.2 * currentScale);
  keepClear(el, 0.5);
  const fx = lineFx(view);
  if (!fx) return;
  const anim = Math.min(180, fx.dur * 0.4);
  const step = tapes.length > 1 ? Math.max(0, Math.min(110, (Math.min(fx.dur * 0.5, 1100) - anim) / (tapes.length - 1))) : 0;
  tapes.forEach((t, i) => timeline.add(t, [
    { opacity: 0, transform: 'translateY(-0.3em) scale(1.08)' },
    { opacity: 1, transform: 'translateY(0.03em) scale(0.99)', offset: 0.7 },
    { opacity: 1, transform: 'none' },
  ], { delay: step * i, duration: anim }, fx.start));
}

/* Echo: the line solid, with three outlined copies stacked behind it that spring out on each new line. */
function buildEcho(view) {
  resetStage('echo');
  const H = screenH(), W = screenW();
  const cur = currentEl(view);
  const text = cur.textContent;
  cur.textContent = '';
  const main = document.createElement('span');
  main.className = 'echo-main'; main.textContent = text;
  cur.appendChild(main);
  const nxt = nextEl(view);
  stage.append(cur, nxt);
  fitHeight(nxt, H * 0.12);
  const usable = H - 104 - nxt.getBoundingClientRect().height - H * 0.024;
  fillFit(cur, W * 0.84, usable * Math.min(1, 0.76 * currentScale), H * 0.3 * currentScale);
  // Copies are added after sizing (their offsets would otherwise count as overflow); screen readers skip them.
  const copies = [3, 2, 1].map((k) => {
    const c = document.createElement('span');
    c.className = 'echo-copy e' + k; c.dataset.k = String(k); c.textContent = text;
    c.setAttribute('aria-hidden', 'true');
    return c;
  });
  cur.prepend(...copies);
  keepClear(cur, 0.14);
  const fx = lineFx(view);
  if (!fx) return;
  const duration = Math.max(1, Math.min(560, fx.dur - 90));
  for (const c of copies) {
    const k = Number(c.dataset.k), d = 0.05 * k, op = [1, 0.72, 0.45][k - 1];
    timeline.add(c, [
      { transform: 'translate(0em, 0em)', opacity: 0 },
      { transform: `translate(${d * 1.7}em, ${d * 1.7}em)`, opacity: op, offset: 0.45, easing: 'cubic-bezier(0.3, 0, 0.4, 1)' },
      { transform: `translate(${d * 0.85}em, ${d * 0.85}em)`, opacity: op, offset: 0.75 },
      { transform: `translate(${d}em, ${d}em)`, opacity: op },
    ], { delay: (k - 1) * Math.min(45, fx.dur * 0.04), duration }, fx.start);
  }
}

/* Sticky notes: each line on its own note; the two before it peek out behind, dimmed. */
const NOTE_TILT = [-3.2, 2.6, -1.8, 3.4, -2.6, 1.9];
const NOTE_SPOTS = [{ x: 0, y: 0 }, { x: -0.11, y: -0.065 }, { x: 0.1, y: -0.1 }, { x: 0.18, y: -0.2 }];
function buildNotes(view) {
  resetStage('stickynotes');
  const H = screenH(), W = screenW();
  const { lines, idx } = view;
  const fsr = $('btnFs').getBoundingClientRect();
  const tilt = (i) => NOTE_TILT[((i % 6) + 6) % 6];
  const place = (spot, i, side) => `translate(${spot.x * side}px, ${spot.y * side}px) rotate(${tilt(i)}deg)`;
  const cx = W / 2, cy = 84 + (H - 84 - 24) / 2;
  const tall = isPortrait() ? 1.3 : 1;          // portrait: a taller note uses the height
  let side = Math.min(W * (isPortrait() ? 0.74 : 0.56), ((H - 84 - 24) * 0.84) / tall);
  let notes = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    stage.replaceChildren();
    notes = [];
    for (let back = 2; back >= 0; back--) {
      const i = idx - back;
      if (back > 0 && i < 0) continue;            // nothing sung before it yet
      const n = document.createElement('div');
      n.className = 'note' + (back ? ' back' : ' front');
      n.dataset.tone = String((((i < 0 ? 0 : i) % 3) + 3) % 3);
      Object.assign(n.style, { width: side + 'px', height: side * tall + 'px', left: cx - side / 2 + 'px', top: cy - (side * tall) / 2 + 'px' });
      n.style.setProperty('--note-pad', side * 0.09 + 'px');
      n.style.transform = place(NOTE_SPOTS[back], i, side);
      const line = back ? lineEl(lines[i].text, 'context') : currentEl(view);
      n.appendChild(line);
      if (back) {
        const shade = document.createElement('div'); shade.className = 'shade';
        n.appendChild(shade);
      }
      stage.appendChild(n);
      fillFit(line, side * 0.82, (side * tall - side * 0.18) * (back ? 1 : Math.min(1, 0.8 * currentScale)), H * 0.22 * currentScale);
      notes.push({ el: n, back, i, line });
    }
    const boxes = notes.map((n) => n.el.getBoundingClientRect());
    const front = textBox(notes[notes.length - 1].line);
    const inside = boxes.every((b) => b.left >= 8 && b.right <= W - 8 && b.top >= 8 && b.bottom <= H - 8);
    const under = fsr.width > 0 && boxes.some((b) => b.right > fsr.left - 6 && b.top < fsr.bottom + 6)
      && front.right > fsr.left - 6 && front.top < fsr.bottom + 6;
    if (inside && !under) break;
    side *= 0.93;
  }
  const fx = lineFx(view);
  if (!fx) return;
  const d = fx.ms(440);
  for (const { el, back, i } of notes) {
    const to = place(NOTE_SPOTS[back], i, side);
    if (!back) {
      timeline.add(el, [
        { opacity: 0, transform: `translate(0px, ${-0.35 * side}px) rotate(${tilt(i) - 9}deg) scale(1.06)`, easing: 'cubic-bezier(0.3, 0.1, 0.4, 1)' },
        { opacity: 1, transform: `translate(0px, ${0.012 * side}px) rotate(${tilt(i) + 0.8}deg) scale(1)`, offset: 0.78 },
        { opacity: 1, transform: to },
      ], { duration: d }, fx.start);
    } else {
      // the notes underneath move back one place as the new one lands
      timeline.add(el, [{ transform: place(NOTE_SPOTS[back - 1], i, side) }, { transform: to }], { duration: d, easing: 'cubic-bezier(0.3, 0.6, 0.3, 1)' }, fx.start);
      if (back === 1) timeline.add(el.querySelector('.shade'), [{ opacity: 0 }, { opacity: 1 }], { duration: d }, fx.start);
    }
  }
  // The note that was third slides away and fades.
  if (idx - 3 >= 0) {
    const n = document.createElement('div');
    n.className = 'note gone'; n.dataset.tone = String((idx - 3) % 3); n.setAttribute('aria-hidden', 'true');
    Object.assign(n.style, { width: side + 'px', height: side * tall + 'px', left: cx - side / 2 + 'px', top: cy - (side * tall) / 2 + 'px', opacity: '0' });
    const shade = document.createElement('div'); shade.className = 'shade';
    n.appendChild(shade);
    stage.prepend(n);
    timeline.add(n, [
      { opacity: 1, transform: place(NOTE_SPOTS[2], idx - 3, side) },
      { opacity: 0, transform: place(NOTE_SPOTS[3], idx - 3, side) },
    ], { duration: d }, fx.start);
  }
}

Object.assign(LAYOUTS, {
  stack: buildStack,
  block: buildBlock,
  highlighter: buildHighlighter,
  focus: buildFocus,
  punch: (view) => buildFlash(view, 'punch'),
  sticker: buildSticker,
  comic: buildComic,
  bounce: buildBounce,
  flipboard: buildFlipboard,
  labelmaker: buildLabel,
  echo: buildEcho,
  stickynotes: buildNotes,
});

// Counts the rows the text is laid out in (rows past the clamp are laid out too). Not scrollHeight:
// that also counts letters drawn above or below a tightly spaced line.
function fitsRows(el) {
  const vis = el.querySelector(':scope > .ctx-vis') || el;
  const range = document.createRange(); range.selectNodeContents(vis);
  const cs = getComputedStyle(el), lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
  const tops = [];
  for (const r of range.getClientRects()) {
    if (r.width > 0 && r.height > 0 && !tops.some(t => Math.abs(t - r.top) < lh * 0.5)) tops.push(r.top);
    if (tops.length > 2) return false;
  }
  return true;
}
// Only plain-text lines that the clamp applies to: sticky notes show the whole line, and Flipboard's
// previous row is a board of cells.
function clamped(el) {
  const cs = getComputedStyle(el);
  return cs.webkitLineClamp === '2' && !/grid|flex|none/.test(cs.display)   // Chrome reports flow-root or -webkit-box
    && [...el.children].every((c) => c.classList.contains('ctx-vis') || c.classList.contains('sr'));
}
// Neighbouring lines take at most two rows (the clamp in the CSS). Afterwards each is unclipped, so
// nothing above or below its letters is lost; one longer than two rows is first shortened to whole words.
// Reads all, then writes all, so the page lays out once unless a line has to be shortened.
function clipContext() {
  const els = [...stage.querySelectorAll('.line.context')].filter(clamped);
  for (const el of els) {
    el.classList.remove('ctx-fits', 'ctx-cut');
    if (el.querySelector(':scope > .ctx-vis')) el.textContent = el.dataset.full;   // shortened on an earlier pass
  }
  const fits = els.map(fitsRows);
  els.forEach((el, i) => { if (fits[i]) el.classList.add('ctx-fits'); else shortenContext(el); });
}
function shortenContext(el) {
  const full = el.textContent, words = full.split(/\s+/).filter(Boolean);
  const vis = document.createElement('span'); vis.className = 'ctx-vis'; vis.setAttribute('aria-hidden', 'true');
  const sr = document.createElement('span'); sr.className = 'sr'; sr.textContent = full;
  const show = (n) => { vis.textContent = words.slice(0, n).join(' ').replace(/[\s,;:.!?¿¡–—-]+$/, '') + '…'; };
  el.dataset.full = full;
  el.replaceChildren(vis, sr);
  let lo = 0, hi = words.length - 1;                // lo words fit; hi words may not
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; show(mid); if (fitsRows(el)) lo = mid; else hi = mid - 1; }
  if (lo === 0) { el.textContent = full; el.classList.add('ctx-cut'); return; }
  show(lo);
  el.classList.add('ctx-fits');
}

// render() runs on a 250 ms interval and, while synced lyrics play, exactly when the next line is due.
let lineTimer = null;
function scheduleNextLine(view) {
  clearTimeout(lineTimer);
  if (!player.playing || !view.synced) return;
  const next = view.lines[view.idx + 1];
  if (next) lineTimer = setTimeout(render, Math.max(0, next.t - lineLead - view.pos) + 1);
}
function render() {
  if (!started || !$('setup').hidden) return;
  const L = player.lyrics;
  if (songOpen()) refreshSongPanel();
  // No lyrics, or an instrumental: the song's cover instead (when it has one and it loads).
  if (player.trackId && (L.kind === 'none' || L.kind === 'instrumental') && showArt(L.kind)) {
    if (renderedKey !== 'art:' + player.trackId) {
      setMessage(''); resetStage('message');
      renderedKey = 'art:' + player.trackId; builtKey = '';
    }
    return;
  }
  hideArt();
  if (!player.trackId) return setMessage(player.idleMessage || 'Nothing playing on Spotify');
  if (L.kind === 'loading') {
    if (renderedKey !== 'loading:' + player.trackId) { setMessage(''); stage.replaceChildren(); renderedKey = 'loading:' + player.trackId; builtKey = ''; }
    return;
  }
  if (L.kind === 'none') {
    const artists = (player.item?.artists || []).map((a) => a.name).join(', ');
    return setMessage('No lyrics found\n' + (player.item?.name || '') + (artists ? ' — ' + artists : ''));
  }
  const view = currentView();
  const style = STYLES[currentStyle];
  const base = [currentStyle, player.trackId, L.kind, layoutGen].join('|');
  const key = base + '|' + view.idx;
  scheduleNextLine(view);
  if (key === renderedKey) { timeline.sync(); return; }
  setMessage('');
  if (base === builtKey && view.synced && player.playing) noteLineLatency(performance.now());   // a line change, not a rebuild
  const need = String(marksNeed());   // a change on the root restyles the whole page, so only when it differs
  if (root.style.getPropertyValue('--marks-need') !== need) root.style.setProperty('--marks-need', need);
  (LAYOUTS[style.layout] || buildWindow)(view, style, base === builtKey);
  clipContext();
  renderedKey = key;
  builtKey = base;
  timeline.gen = -1;
  timeline.sync();
}

function loadLyrics(item) {
  player.lyrics = { kind: 'loading' };
  player.lyricsLoading = true;
  player.lyricsAttempts++;
  invalidate();
  findLyrics(item)
    .then((lyrics) => { if (player.trackId === item.id) player.lyrics = lyrics; })
    .catch(() => { if (player.trackId === item.id) player.lyrics = { kind: 'none', failed: true }; })
    .finally(() => { player.lyricsLoading = false; invalidate(); render(); });
}

/* ---------- Polling loop ---------- */
let pollTimer = null;
let failures = 0;

function schedulePoll(ms) {
  clearTimeout(pollTimer);
  if (document.hidden) return; // resumes when the screen is visible again
  pollTimer = setTimeout(poll, ms);
}
async function poll() {
  let next = POLL_IDLE_MS;
  try {
    const result = await fetchNowPlaying();
    failures = 0;
    const data = result.data;
    if (result.nothing || !data || !data.item) {
      player.trackId = null; player.item = null; player.playing = false;
      player.idleMessage = data && data.currently_playing_type === 'ad' ? 'Advert playing' :
        data && data.currently_playing_type === 'episode' ? 'Podcast playing — no lyrics' : 'Nothing playing on Spotify';
      next = POLL_IDLE_MS;
    } else {
      const item = data.item;
      item.id = item.id || item.uri; // local files have no Spotify ID
      if (item.id !== player.trackId) {
        player.trackId = item.id; player.item = item; player.durationMs = item.duration_ms;
        player.lyricsAttempts = 0;
        loadLyrics(item);
      } else if (player.lyrics.failed && !player.lyricsLoading && player.lyricsAttempts < 3) {
        loadLyrics(item); // LRCLIB was unreachable last time; try again
      }
      player.idleMessage = '';
      // An answer from before our own play, pause or seek reached Spotify is ignored; ask again shortly.
      const held = guardRejects(data, result);
      if (!held) applySample(data, result);
      if (held) {
        next = 500;
      } else if (player.playing) {
        // Check again shortly after the song should end, so the next song's lyrics appear quickly.
        const remaining = player.durationMs - (positionMs() - offsetMs);
        next = Math.max(800, Math.min(POLL_PLAYING_MS, remaining + 300));
        // Just after a new song, seek or resume: two quicker checks narrow the song clock (see applySample).
        if (clockFresh > 0) { clockFresh--; next = Math.min(next, 1000); }
      } else {
        next = POLL_PAUSED_MS;
      }
      if (quickPolls > 0) { quickPolls--; next = Math.min(next, 500); }
    }
  } catch (err) {
    if (err.code === 'signed_out') { showSetup('Your Spotify sign-in expired. Please connect again.'); return; }
    if (err.code === 'forbidden') {
      // Shown in place of the lyrics until Spotify allows access (render would otherwise replace it).
      player.trackId = null; player.item = null; player.playing = false; player.idleMessage = err.message;
      next = 60000;
    }
    else if (err.code === 'rate_limited') { next = err.waitMs; }
    else { failures++; next = Math.min(60000, 5000 * 2 ** Math.min(failures - 1, 4)); }
  }
  if (!player.trackId && quickPolls > 0) { quickPolls--; next = Math.min(next, 500); }
  render();   // apply a new clock, track or message now rather than on the next tick
  schedulePoll(next);
}

/* ---------- Screen awake + full screen ---------- */
let wakeLock = null;
async function keepAwake() {
  try {
    if (wakeLock && !wakeLock.released) return;   // already held (it is released when the page is hidden)
    if ('wakeLock' in navigator && !document.hidden) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* not supported or refused; the tablet's own settings still apply */ }
}
const installedFullscreen = () => matchMedia('(display-mode: fullscreen)').matches;
function toggleFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  const el = document.documentElement;
  if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}
let fsTimer = null;
function refreshFsButton() {
  const btn = $('btnFs');
  const fs = !!document.fullscreenElement;
  // Opened from the home-screen icon it is already full screen, so the button has nothing to do.
  btn.hidden = installedFullscreen() && !fs;
  document.documentElement.classList.toggle('is-fs', fs);
  btn.setAttribute('aria-label', fs ? 'Exit full screen' : 'Enter full screen');
  btn.title = fs ? 'Exit full screen' : 'Full screen';
  btn.classList.remove('faded');
  clearTimeout(fsTimer);
  // In full screen the button fades after 3 seconds and comes back on a tap.
  if (fs) fsTimer = setTimeout(() => btn.classList.add('faded'), 3000);
}
document.addEventListener('fullscreenchange', refreshFsButton);
$('btnFs').addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreen(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(pollTimer); }
  // Back on screen: the song may have been moved or paused meanwhile, so the next answer starts the clock afresh.
  else { keepAwake(); clock.samples = []; if ($('setup').hidden && store.json(KEY.tokens)) poll(); }
});
// Back online (the tablet's Wi-Fi dropped): ask Spotify straight away instead of waiting out the back-off
// (up to a minute), and give lyrics that failed to load while offline a fresh set of tries.
window.addEventListener('online', () => {
  if (!started || document.hidden || !$('setup').hidden || !store.json(KEY.tokens)) return;
  failures = 0;
  if (player.lyrics.failed) player.lyricsAttempts = 0;
  poll();
});

/* ---------- Hidden controls ---------- */
let hudTimer = null;
function updateOffsetLabel() {
  const s = Math.abs(offsetMs / 1000).toFixed(2) + ' s';
  $('offsetLabel').textContent = offsetMs === 0 ? 'In sync' : offsetMs > 0 ? s + ' earlier' : s + ' later';
}
/* The controls dock along the bottom. While it shows, the lyrics area gives up its height (--hud-h), so the
   lyrics refit above it (same mechanics as the Style panel) and no line is ever under a button. */
function fitHud() {
  const h = $('hud').hidden ? 0 : $('hud').offsetHeight;
  if (root.style.getPropertyValue('--hud-h') !== h + 'px') { root.style.setProperty('--hud-h', h + 'px'); return true; }
  return false;
}
function showHud() {
  const artists = (player.item?.artists || []).map((a) => a.name).join(', ');
  const kind = { plain: 'Lyrics not time-synced', instrumental: 'Instrumental', none: 'No lyrics found' }[player.lyrics.kind] || '';
  $('hudTitle').textContent = player.item ? player.item.name : 'Lyrical';
  $('hudSub').textContent = [artists, kind].filter(Boolean).join(' · ');
  const art = coverOf(player.item, true);
  if (art) $('hudArt').src = art; else $('hudArt').removeAttribute('src');
  const wasHidden = $('hud').hidden;
  $('hud').hidden = false;
  updateControls();
  root.classList.add('show-cursor');
  if (wasHidden && fitHud()) { syncShape(); invalidate(); render(); }
  clearTimeout(hudTimer);
  hudTimer = setTimeout(hideHud, HUD_TIMEOUT_MS);
}
function hideHud() {
  clearTimeout(hudTimer);
  if ($('hud').hidden) return;
  $('hud').hidden = true;
  root.classList.remove('show-cursor');
  if (fitHud()) { syncShape(); invalidate(); render(); }
}

/* ---------- Styles ---------- */
// A style bundles colours and background (CSS, by data-style), a layout and a default font.
// `win` adjusts the classic window layout: lines before/after the current one as
// [landscape, portrait], alignment, placement and the share of the height the current line may use.
// `tile` picks the preview layout in the chooser.
const GROUPS = ['Classic', 'Calm', 'Bold', 'Playful'];
const STYLES = {
  ink:      { name: 'Ink', group: 'Classic', font: 'bricolage', layout: 'window' },
  amber:    { name: 'Amber', group: 'Classic', font: 'bricolage', layout: 'window' },
  paper:    { name: 'Paper', group: 'Classic', font: 'bricolage', layout: 'window' },
  spotlight: { name: 'Spotlight', group: 'Classic', font: 'inter', layout: 'spotlight', tile: 'spotlight' },
  subtitle: { name: 'Subtitle', group: 'Classic', font: 'inter', layout: 'window', tile: 'subtitle',
              win: { before: [0, 0], after: [1, 1], place: 'bottom', maxCur: 0.3 } },
  songbook: { name: 'Songbook', group: 'Calm', font: 'fraunces', layout: 'window', tile: 'left',
              win: { before: [2, 3], after: [3, 4], align: 'left', maxCur: 0.42 } },
  notebook: { name: 'Notebook', group: 'Calm', font: 'caveat', layout: 'notebook', tile: 'notebook' },
  aurora:   { name: 'Aurora', group: 'Calm', font: 'bricolage', layout: 'window' },
  night:    { name: 'Night', group: 'Calm', font: 'inter', layout: 'window' },
  credits:  { name: 'Credits', group: 'Calm', font: 'inter', layout: 'credits', tile: 'credits' },
  typewriter: { name: 'Typewriter', group: 'Calm', font: 'specialelite', layout: 'typewriter', tile: 'typewriter',
              sample: ['and the city lights go low', 'Sing it back to me', ''] },
  solo:     { name: 'Solo', group: 'Bold', font: 'bricolage', layout: 'solo', tile: 'solo' },
  poster:   { name: 'Poster', group: 'Bold', font: 'anton', layout: 'poster', tile: 'poster',
              sample: ['', 'Sing it back', 'under a silver sky'] },
  contrast: { name: 'High Contrast', group: 'Bold', font: 'atkinson', layout: 'window', tile: 'contrast',
              win: { before: [0, 0], after: [1, 1], maxCur: 0.6 } },
  outline:  { name: 'Outline', group: 'Bold', font: 'bricolage', layout: 'window' },
  duo:      { name: 'Duo', group: 'Bold', font: 'bricolage', layout: 'duo', tile: 'duo',
              sample: ['', 'Sing it back to me', 'under a silver sky'] },
  flash:    { name: 'Flash', group: 'Bold', font: 'bricolage', layout: 'flash', tile: 'flash',
              sample: ['', 'Sing', 'Sing it back to me'] },
  neon:     { name: 'Neon', group: 'Bold', font: 'tiltneon', layout: 'window' },
  stack:    { name: 'Stack', group: 'Bold', font: 'oswald', layout: 'stack', tile: 'stack' },
  block:    { name: 'Colour block', group: 'Bold', font: 'syne', layout: 'block', tile: 'block' },
  highlighter: { name: 'Highlighter', group: 'Bold', font: 'youngserif', layout: 'highlighter', tile: 'highlighter' },
  focus:    { name: 'Focus', group: 'Bold', font: 'spacegrotesk', layout: 'focus', tile: 'focus' },
  punch:    { name: 'Punch', group: 'Bold', font: 'anton', layout: 'punch', tile: 'punch',
              sample: ['', 'Sing', 'Sing it back to me'] },
  karaoke:  { name: 'Karaoke', group: 'Playful', font: 'bricolage', layout: 'karaoke', tile: 'karaoke' },
  arcade:   { name: 'Arcade', group: 'Playful', font: 'pressstart', layout: 'window' },
  retro:    { name: 'Retro', group: 'Playful', font: 'righteous', layout: 'window' },
  terminal: { name: 'Terminal', group: 'Playful', font: 'vt323', layout: 'terminal', tile: 'terminal',
              sample: ['> the city lights go low', '> Sing it back', ''] },
  chat:     { name: 'Chat', group: 'Playful', font: 'inter', layout: 'chat', tile: 'chat',
              sample: ['the city lights go low', 'Sing it back to me', ''] },
  sticker:  { name: 'Sticker', group: 'Playful', font: 'fredoka', layout: 'sticker', tile: 'sticker' },
  comic:    { name: 'Comic', group: 'Playful', font: 'marker', layout: 'comic', tile: 'comic' },
  bounce:   { name: 'Bounce', group: 'Playful', font: 'poppins', layout: 'bounce', tile: 'bounce' },
  flipboard: { name: 'Flipboard', group: 'Playful', font: 'bebas', layout: 'flipboard', tile: 'flipboard',
               sample: ['the city lights', 'Sing it back', ''] },
  labelmaker: { name: 'Label maker', group: 'Playful', font: 'mono', layout: 'labelmaker', tile: 'labelmaker' },
  echo:     { name: 'Echo', group: 'Playful', font: 'archivoblack', layout: 'echo', tile: 'echo' },
  stickynotes: { name: 'Sticky notes', group: 'Playful', font: 'kalam', layout: 'stickynotes', tile: 'stickynotes' },
};
const SCALES = [0.85, 1, 1.15, 1.3];
// Google Fonts families for each choice; Bricolage is already loaded by the page head.
// `group` sets where the font appears in the chooser; the CSS for each key is under [data-font].
const FONT_GROUPS = ['Sans', 'Serif', 'Display', 'Handwriting', 'Mono and retro'];
const FONTS = {
  bricolage:    { name: 'Bricolage', group: 'Sans', css: "'Bricolage Grotesque'", weight: 800, family: null },
  inter:        { name: 'Inter', group: 'Sans', css: 'Inter', weight: 800, family: 'Inter:wght@400..900' },
  poppins:      { name: 'Poppins', group: 'Sans', css: 'Poppins', weight: 700, family: 'Poppins:wght@700' },
  spacegrotesk: { name: 'Space Grotesk', group: 'Sans', css: "'Space Grotesk'", weight: 700, family: 'Space+Grotesk:wght@700' },
  atkinson:     { name: 'Atkinson', group: 'Sans', css: "'Atkinson Hyperlegible'", weight: 700, family: 'Atkinson+Hyperlegible:wght@400;700' },
  fredoka:      { name: 'Fredoka', group: 'Sans', css: 'Fredoka', weight: 600, family: 'Fredoka:wght@600' },
  fraunces:     { name: 'Fraunces', group: 'Serif', css: 'Fraunces', weight: 600, family: 'Fraunces:opsz,wght@9..144,400..700' },
  playfair:     { name: 'Playfair', group: 'Serif', css: "'Playfair Display'", weight: 700, family: 'Playfair+Display:wght@400..900' },
  instrument:   { name: 'Instrument Serif', group: 'Serif', css: "'Instrument Serif'", weight: 400, family: 'Instrument+Serif' },
  robotoslab:   { name: 'Roboto Slab', group: 'Serif', css: "'Roboto Slab'", weight: 700, family: 'Roboto+Slab:wght@700' },
  youngserif:   { name: 'Young Serif', group: 'Serif', css: "'Young Serif'", weight: 400, family: 'Young+Serif' },
  alfaslab:     { name: 'Alfa Slab One', group: 'Serif', css: "'Alfa Slab One'", weight: 400, family: 'Alfa+Slab+One' },
  bebas:        { name: 'Bebas', group: 'Display', css: "'Bebas Neue'", weight: 400, family: 'Bebas+Neue' },
  anton:        { name: 'Anton', group: 'Display', css: 'Anton', weight: 400, family: 'Anton' },
  oswald:       { name: 'Oswald', group: 'Display', css: 'Oswald', weight: 600, family: 'Oswald:wght@600' },
  archivoblack: { name: 'Archivo Black', group: 'Display', css: "'Archivo Black'", weight: 400, family: 'Archivo+Black' },
  syne:         { name: 'Syne', group: 'Display', css: 'Syne', weight: 800, family: 'Syne:wght@800' },
  tiltneon:     { name: 'Tilt Neon', group: 'Display', css: "'Tilt Neon'", weight: 400, family: 'Tilt+Neon' },
  caveat:       { name: 'Caveat', group: 'Handwriting', css: 'Caveat', weight: 700, family: 'Caveat:wght@400..700' },
  marker:       { name: 'Permanent Marker', group: 'Handwriting', css: "'Permanent Marker'", weight: 400, family: 'Permanent+Marker' },
  pacifico:     { name: 'Pacifico', group: 'Handwriting', css: 'Pacifico', weight: 400, family: 'Pacifico' },
  kalam:        { name: 'Kalam', group: 'Handwriting', css: 'Kalam', weight: 700, family: 'Kalam:wght@700' },
  amatic:       { name: 'Amatic SC', group: 'Handwriting', css: "'Amatic SC'", weight: 700, family: 'Amatic+SC:wght@700' },
  gochi:        { name: 'Gochi Hand', group: 'Handwriting', css: "'Gochi Hand'", weight: 400, family: 'Gochi+Hand' },
  mono:         { name: 'Space Mono', group: 'Mono and retro', css: "'Space Mono'", weight: 700, family: 'Space+Mono:wght@400;700' },
  vt323:        { name: 'VT323', group: 'Mono and retro', css: 'VT323', weight: 400, family: 'VT323' },
  specialelite: { name: 'Special Elite', group: 'Mono and retro', css: "'Special Elite'", weight: 400, family: 'Special+Elite' },
  pressstart:   { name: 'Press Start', group: 'Mono and retro', css: "'Press Start 2P'", weight: 400, family: 'Press+Start+2P' },
  righteous:    { name: 'Righteous', group: 'Mono and retro', css: 'Righteous', weight: 400, family: 'Righteous' },
  doto:         { name: 'Doto', group: 'Mono and retro', css: 'Doto', weight: 900, family: 'Doto:wght@900' },
};

// Saved choices. Before styles existed there was a "Look" (ink, amber, paper, or the older "serif"):
// carry it over once, keeping the saved font and size.
(function migrate() {
  if (store.get(KEY.style)) return;
  const look = store.get(KEY.theme);
  if (look === 'serif') { store.set(KEY.style, 'ink'); store.set(KEY.font, 'fraunces'); }
  else if (look && look in STYLES) store.set(KEY.style, look);
})();
let currentStyle = store.get(KEY.style) in STYLES ? store.get(KEY.style) : 'ink';
let currentFont = store.get(KEY.font) in FONTS ? store.get(KEY.font) : STYLES[currentStyle].font;
let currentScale = SCALES.includes(Number(store.get(KEY.scale))) ? Number(store.get(KEY.scale)) : 1;

function loadFont(key) {
  const f = FONTS[key];
  if (!f || !f.family || document.getElementById('font-' + key)) return;
  const link = document.createElement('link');
  link.id = 'font-' + key; link.rel = 'stylesheet';
  link.href = 'https://fonts.googleapis.com/css2?family=' + f.family + '&display=swap';
  // Re-fit once the font has arrived, as widths change. If it never arrives, the font stack in the
  // CSS falls back to one of the existing fonts.
  link.addEventListener('load', () => {
    if (key === currentFont) document.fonts.load(FONTS[key].weight + ' 40px ' + FONTS[key].css).then(invalidate, invalidate);
  });
  document.head.appendChild(link);
}
// Re-fit when the font on screen finishes loading: until then the text is laid out in the fallback font,
// and a wider or taller real font would otherwise overflow.
document.fonts.addEventListener('loadingdone', (e) => {
  const fam = FONTS[currentFont].css.replace(/["']/g, '');
  if (e.fontfaces.some((ff) => ff.family.replace(/["']/g, '') === fam)) invalidate();
});
function applyStyle() {
  root.dataset.style = currentStyle;
  root.dataset.font = currentFont;
  root.style.setProperty('--scale', String(currentScale));
  loadFont(currentFont);
  const bg = getComputedStyle(root).getPropertyValue('--bg').trim() || '#0D0B0A';
  document.querySelector('meta[name="theme-color"]').content = bg;
  markChooser();
  invalidate();
  render();
}

/* ---------- Style chooser ---------- */
const SAMPLE = ['and the city lights go low', 'Sing it back to me', 'under a silver sky'];
/* Some previews need their sample split into words or letters, or copied for an echo. */
function decorateTile(art, kind) {
  const c = art.querySelector('.c');
  const text = c.textContent;
  const span = (cls, t) => { const e = document.createElement('span'); e.className = cls; e.textContent = t; return e; };
  if (kind === 'bounce' || kind === 'labelmaker') {
    c.textContent = '';
    text.split(' ').forEach((w, i) => { if (i) c.append(' '); c.appendChild(span('w', w)); });
  } else if (kind === 'flipboard') {
    c.textContent = '';
    text.split(' ').forEach((w, i) => {   // words stay whole when the preview wraps
      if (i) c.appendChild(span('k', ''));
      const g = span('kw', '');
      [...w].forEach((ch) => g.appendChild(span('k', ch)));
      c.appendChild(g);
    });
  } else if (kind === 'stack') {
    c.textContent = '';
    ['Sing it', 'back', 'to me'].forEach((t) => c.appendChild(span('r', t)));
  } else if (kind === 'highlighter') {
    c.textContent = '';
    c.appendChild(span('m', text));
  } else if (kind === 'focus') {
    c.textContent = '';
    text.split(' ').forEach((w, i) => { if (i) c.append(' '); c.appendChild(span('w', w)); });
  } else if (kind === 'echo') {
    c.textContent = '';
    [3, 2, 1].forEach((k) => c.appendChild(span('e e' + k, text)));
    c.appendChild(span('m', text));
  }
}
/* A card: the button that chooses (a preview and the name) and, beside it, the favourite star. */
const STAR_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 2.6l2.8 6 6.5.75-4.85 4.45 1.32 6.42L12 16.98l-5.77 3.24 1.32-6.42L2.7 9.35l6.5-.75z"/></svg>';
function card(pick, art, label, kind, id) {
  const wrap = document.createElement('div');
  wrap.className = 'card';
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'tile' + (kind === 'font' ? ' font-tile' : '');
  btn.dataset[pick] = id;
  const name = document.createElement('span');
  name.className = 'tile-name'; name.textContent = label;
  btn.append(art, name);
  const star = document.createElement('button');
  star.type = 'button'; star.className = 'fav'; star.dataset.fav = kind + ':' + id; star.dataset.name = label;
  star.innerHTML = STAR_SVG;            // fixed markup, no lyrics or saved data in it
  wrap.append(btn, star);
  return wrap;
}
function styleCard(id) {
  const s = STYLES[id];
  const art = document.createElement('span');
  art.className = 'tile-art';
  art.dataset.style = id; art.dataset.font = s.font; art.dataset.layout = s.tile || s.layout;
  art.setAttribute('aria-hidden', 'true');
  ['p', 'c', 'n'].forEach((cls, i) => {
    const t = document.createElement('span');
    t.className = cls; t.textContent = (s.sample || SAMPLE)[i];
    art.appendChild(t);
  });
  decorateTile(art, s.tile || s.layout);
  return card('pickStyle', art, s.name, 'style', id);
}
// Font tiles: the sample line in each font, in the colours of the style now selected.
function fontCard(key) {
  const art = document.createElement('span');
  art.className = 'tile-art';
  art.dataset.style = currentStyle; art.dataset.font = key; art.dataset.layout = 'font';
  art.setAttribute('aria-hidden', 'true');
  const t = document.createElement('span');
  t.className = 'c'; t.textContent = SAMPLE[1];
  art.appendChild(t);
  return card('pickFont', art, FONTS[key].name, 'font', key);
}

/* Favourites: two lists (styles, fonts), oldest first, saved with the other choices on this device.
   Names that no longer exist are dropped; an unreadable value starts empty. */
function loadFavs(key, known) {
  const v = store.json(key);
  const list = Array.isArray(v) ? [...new Set(v.filter((id) => typeof id === 'string' && Object.hasOwn(known, id)))] : [];
  if (Array.isArray(v) && list.length !== v.length) store.set(key, JSON.stringify(list));
  return list;
}
const favs = { style: loadFavs(KEY.favStyles, STYLES), font: loadFavs(KEY.favFonts, FONTS) };
/* The Favourites row at the top of the Style or Font section; not shown when empty. */
function renderFavs(kind) {
  const host = kind === 'style' ? $('styleGroups') : $('fontGroups');
  host.querySelector(':scope > .fav-block')?.remove();
  if (!favs[kind].length) return;
  const block = document.createElement('div');
  block.className = 'fav-block';
  const h = document.createElement('h3');
  h.className = 'grp'; h.id = 'grp-' + kind + '-fav';
  h.textContent = 'Favourites';
  const grid = document.createElement('div');
  grid.className = kind === 'style' ? 'tiles' : 'tiles fonts';
  for (const id of favs[kind]) grid.appendChild(kind === 'style' ? styleCard(id) : fontCard(id));
  block.append(h, grid);
  host.prepend(block);
  renderJumps(kind);
}
/* The sticky row of group chips at the top of Styles and Fonts: Favourites (when there are any), then each
   group with its count. A chip scrolls its group to the top of the list. */
function renderJumps(kind) {
  const bar = $(kind === 'style' ? 'styleJumps' : 'fontJumps');
  const groups = kind === 'style'
    ? GROUPS.map((g) => [g, Object.values(STYLES).filter((x) => x.group === g).length])
    : FONT_GROUPS.map((g) => [g, Object.values(FONTS).filter((x) => x.group === g).length]);
  const items = (favs[kind].length ? [['Favourites', favs[kind].length, 'fav']] : []).concat(groups.map(([g, n]) => [g, n, slug(g)]));
  const row = document.createElement('div'); row.className = 'jumps-row';
  bar.replaceChildren(row);
  row.append(...items.map(([label, n, key]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.jump = 'grp-' + kind + '-' + key;
    b.append(label === 'Favourites' ? '★ Favourites' : label === 'Mono and retro' ? 'Mono' : label);
    const c = document.createElement('span'); c.className = 'n'; c.textContent = n; b.append(c);
    b.setAttribute('aria-label', label + ', ' + n);
    return b;
  }));
}
const slug = (g) => g.toLowerCase().replace(/[^a-z]+/g, '-');
/* Selected marks and stars, on every copy of a card. */
function markChooser() {
  document.querySelectorAll('#styleSheet [data-pick-style]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pickStyle === currentStyle)));
  document.querySelectorAll('#styleSheet [data-pick-font]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pickFont === currentFont)));
  document.querySelectorAll('#fontGroups .tile-art').forEach((a) => { a.dataset.style = currentStyle; });
  document.querySelectorAll('#styleSheet [data-pick-scale]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.pickScale) === currentScale)));
  document.querySelectorAll('#styleSheet [data-fav]').forEach((b) => {
    const [kind, id] = b.dataset.fav.split(':');
    const on = favs[kind].includes(id);
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', (on ? 'Remove ' : 'Add ') + b.dataset.name + (on ? ' from favourites' : ' to favourites'));
  });
  // "Style's font" on the font card that belongs to the style in use
  const own = STYLES[currentStyle].font;
  document.querySelectorAll('#fontGroups [data-pick-font]').forEach((b) => {
    b.querySelector('.own')?.remove();
    if (b.dataset.pickFont === own) {
      const t = document.createElement('span'); t.className = 'own'; t.textContent = 'Style\u2019s font';
      b.append(t);   // a badge over the preview's top left corner; read out with the card's name
    }
  });
  // One line in the header saying what is in use; and, when the font is not the style's own, a way back.
  const sizeName = { 0.85: 'S', 1: 'M', 1.15: 'L', 1.3: 'XL' }[currentScale] || 'M';
  const sum = $('styleSummary');
  sum.replaceChildren();
  const bit = (t) => { const e = document.createElement('b'); e.textContent = t; return e; };
  sum.append(bit(STYLES[currentStyle].name), ' · ', FONTS[currentFont].name, ' · Size ', sizeName);
  $('fontReset').hidden = currentFont === own;
  $('fontResetUsing').textContent = FONTS[currentFont].name;
  $('fontResetName').textContent = FONTS[own].name;
}
/* Star or un-star. Only stars: never chooses the card or changes the lyrics. The card tapped stays where
   it is on screen while the Favourites row above it appears, grows, shrinks or goes. */
function toggleFav(star, fromKeyboard) {
  const [kind, id] = star.dataset.fav.split(':');
  const list = favs[kind];
  const at = list.indexOf(id);
  if (at >= 0) list.splice(at, 1); else list.push(id);
  store.set(kind === 'style' ? KEY.favStyles : KEY.favFonts, JSON.stringify(list));
  const body = document.querySelector('#styleSheet .sheet-body');
  const before = star.getBoundingClientRect().top;
  renderFavs(kind);
  markChooser();
  if (star.isConnected) body.scrollTop += star.getBoundingClientRect().top - before;
  else if (fromKeyboard) {
    // Un-starred from the Favourites row with a keyboard: carry on from the same card in its group.
    const twin = [...document.querySelectorAll('#styleSheet [data-fav]')].find((b) => b.dataset.fav === star.dataset.fav);
    twin?.focus();
  }
}

function buildChooser() {
  const groups = $('styleGroups');
  for (const group of GROUPS) {
    const ids = Object.keys(STYLES).filter((id) => STYLES[id].group === group);
    if (!ids.length) continue;
    groups.append(groupHeading('style', group, ids.length));
    const grid = document.createElement('div');
    grid.className = 'tiles';
    for (const id of ids) grid.appendChild(styleCard(id));
    groups.append(grid);
  }
  for (const group of FONT_GROUPS) {
    const keys = Object.keys(FONTS).filter((k) => FONTS[k].group === group);
    const grid = document.createElement('div');
    grid.className = 'tiles fonts';
    for (const key of keys) grid.appendChild(fontCard(key));
    $('fontGroups').append(groupHeading('font', group, keys.length), grid);
  }
  renderFavs('style'); renderJumps('style');
  renderFavs('font'); renderJumps('font');
  [['S', 'Small', 0.85], ['M', 'Medium', 1], ['L', 'Large', 1.15], ['XL', 'Extra large', 1.3]].forEach(([label, long, v]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.pickScale = String(v); b.setAttribute('aria-label', long);
    const aa = document.createElement('span'); aa.className = 'aa'; aa.textContent = 'Aa'; aa.style.fontSize = Math.round(20 * v) + 'px';
    aa.setAttribute('aria-hidden', 'true');
    const l = document.createElement('span'); l.className = 'lbl'; l.textContent = label; l.setAttribute('aria-hidden', 'true');
    b.append(aa, l);
    $('sizeChips').appendChild(b);
  });
}
function groupHeading(kind, group, n) {
  const h = document.createElement('h3');
  h.className = 'grp'; h.id = 'grp-' + kind + '-' + slug(group);
  h.append(group);
  const c = document.createElement('span'); c.className = 'n'; c.textContent = String(n);
  c.setAttribute('aria-hidden', 'true');
  h.append(c);
  return h;
}
/* Tabs: Styles, Fonts, Size. Arrow keys move between them (one tab stop); each keeps its own scroll. */
const TABS = ['styles', 'fonts', 'size'];
let chooserTab = 'styles';
const tabScroll = {};
function showChooserTab(name, focus = false) {
  const body = document.querySelector('#styleSheet .sheet-body');
  tabScroll[chooserTab] = body.scrollTop;
  chooserTab = name;
  for (const t of TABS) {
    const tab = $('tab-' + t), on = t === name;
    tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
    $('panel-' + t).hidden = !on;
  }
  body.scrollTop = tabScroll[name] || 0;
  if (focus) $('tab-' + name).focus();
}
document.querySelector('#styleSheet .tabs').addEventListener('keydown', (e) => {
  const i = TABS.indexOf(chooserTab);
  const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  showChooserTab(TABS[(to + TABS.length) % TABS.length], true);
});
/* The lyrics area changed size (rotation, window resize, Style panel opened or closed): fit again,
   once per frame however many times this is called. */
let relayoutFrame = 0;
function relayout() {
  cancelAnimationFrame(relayoutFrame);
  relayoutFrame = requestAnimationFrame(() => { fitHud(); syncShape(); invalidate(); render(); });
}
const chooserOpen = () => !$('styleSheet').hidden;
/* Opening the panel narrows (or shortens) the lyrics area at once and fits the lyrics to it in the same
   frame, so the lyrics never sit under the panel. */
function openChooser() {
  if (chooserOpen()) return;
  closeSong();
  Object.keys(FONTS).forEach(loadFont);   // so every preview and font button shows its own typeface
  hideHud();
  $('styleSheet').hidden = false;
  root.classList.add('show-cursor', 'panel-open');
  syncShape(); invalidate(); render();
  $('btnStyle').setAttribute('aria-expanded', 'true');
  if (chooserTab !== 'size') {
    const sel = chooserTab === 'styles' ? '#styleGroups > .tiles [data-pick-style][aria-pressed="true"]' : '#fontGroups > .tiles [data-pick-font][aria-pressed="true"]';
    const selected = document.querySelector(sel);
    // keep it clear of the sticky group chips
    if (selected) { selected.style.scrollMarginTop = '76px'; selected.scrollIntoView({ block: 'nearest' }); }
  }
  $('btnStyleDone').focus({ preventScroll: true });
}
function closeChooser() {
  if (!chooserOpen()) return;
  const hadFocus = $('styleSheet').contains(document.activeElement);
  $('styleSheet').hidden = true;
  root.classList.remove('show-cursor', 'panel-open');
  $('btnStyle').setAttribute('aria-expanded', 'false');
  syncShape(); invalidate(); render();
  if (hadFocus) document.activeElement.blur();   // the controls it came from are hidden again
}
$('btnStyle').addEventListener('click', (e) => { e.stopPropagation(); openChooser(); });
$('btnStyleDone').addEventListener('click', (e) => { e.stopPropagation(); closeChooser(); });
$('styleSheet').addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.fav) { toggleFav(b, e.detail === 0); return; }   // detail 0: Enter or Space, not a tap
  if (b.dataset.tab) { showChooserTab(b.dataset.tab); return; }
  if (b.dataset.jump) {
    const h = $(b.dataset.jump);
    if (h) h.scrollIntoView({ block: 'start', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    return;
  }
  if (b.id === 'btnFontReset') {
    currentFont = STYLES[currentStyle].font; store.set(KEY.font, currentFont);
    applyStyle(); return;
  }
  if (b.dataset.pickStyle) {
    // A style resets the font to its own; Size stays as chosen.
    currentStyle = b.dataset.pickStyle; currentFont = STYLES[currentStyle].font;
    store.set(KEY.style, currentStyle); store.set(KEY.font, currentFont);
  } else if (b.dataset.pickFont) {
    currentFont = b.dataset.pickFont; store.set(KEY.font, currentFont);
  } else if (b.dataset.pickScale) {
    currentScale = Number(b.dataset.pickScale); store.set(KEY.scale, String(currentScale));
  } else return;
  applyStyle();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeChooser(); closeSong(); } });
buildChooser();
applyStyle();

function nudge(ms) {
  offsetMs = Math.round((offsetMs + ms) / 50) * 50;
  store.set(KEY.offset, String(offsetMs));
  updateOffsetLabel(); invalidate(); showHud(); render();
}
// Tap the lyrics to show the controls; tap again to hide them.
// While the Style panel is open, a tap on the lyrics closes it instead.
stage.addEventListener('click', (e) => {
  keepAwake(); refreshFsButton();
  if (chooserOpen()) { closeChooser(); return; }
  if (songOpen()) { closeSong(); return; }
  // With the controls showing, a tap on a lyric line other than the current one jumps the song to it.
  if (!$('hud').hidden && seekToTapped(e.target)) { showHud(); return; }
  if ($('hud').hidden) showHud(); else hideHud();
});
// position = progress + offset, so a larger offset makes each line appear earlier.
$('btnEarlier').addEventListener('click', (e) => { e.stopPropagation(); nudge(+250); });
$('btnLater').addEventListener('click', (e) => { e.stopPropagation(); nudge(-250); });
$('btnSignOut').addEventListener('click', (e) => {
  e.stopPropagation();
  store.del(KEY.tokens);
  clearTimeout(pollTimer);
  showSetup('Signed out.');
});

/* ---------- Spotify controls (12 Dec): play, pause, skip, jump to a line, up next, Lyrics favourites ----------
   All of these need Spotify Premium and the newer scopes (CONTROL_SCOPES). Spotify only controls a device
   that is already playing or paused, so with nothing active the calls fail with 404 and say so. */
function hasControlScopes() {
  const granted = (store.json(KEY.tokens)?.scope || '').split(' ');
  return CONTROL_SCOPES.every((s) => granted.includes(s));
}
async function spotify(method, path, body, retried = false) {
  const token = await accessToken();
  const url = path.startsWith('https://') ? path : 'https://api.spotify.com/v1' + path;
  const headers = { Authorization: 'Bearer ' + token };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401 && !retried) { await accessToken(true); return spotify(method, path, body, true); }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* the player answers some calls with plain text */ }
  if (!res.ok) {
    throw Object.assign(new Error(data?.error?.message || 'Spotify error ' + res.status),
      { status: res.status, reason: data?.error?.reason || '' });
  }
  return data;
}
function controlError(err) {
  if (err.code === 'signed_out') { showSetup('Your Spotify sign-in expired. Please connect again.'); return; }
  const msg = String(err.message || '');
  let text = 'Could not reach Spotify. Check the Wi-Fi and try again.';
  if (err.status === 404) text = 'No active Spotify device. Start playing on a device, then try again.';
  else if (err.status === 403 && err.reason === 'PREMIUM_REQUIRED') text = 'This needs Spotify Premium.';
  else if (err.status === 403 && /scope/i.test(msg)) text = 'Reconnect Spotify to allow this (tap Reconnect).';
  else if (err.status === 403) text = 'Spotify did not allow that: ' + msg;
  else if (err.status === 429) text = 'Spotify is busy. Try again in a moment.';
  else if (err.status) text = 'Spotify error ' + err.status + (msg ? ': ' + msg : '');
  toast(text);
}
let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

/* Our own play, pause or seek changes the clock at once. Spotify's next answers can still describe the moment
   before the command arrived, so for a few seconds answers that disagree with it are ignored (see poll). */
let cmdGuard = null;
let quickPolls = 0;   // after a command, ask Spotify every 0.5 s a few times so its effect shows quickly
function setLocalPlayback(playing, progress) {
  const now = performance.now();
  player.playing = playing;
  clock.samples = []; clock.pending = null; clockFresh = 2;
  if (playing) { player.progressMs = 0; player.sampledAt = now - progress; }
  else { player.progressMs = progress; player.sampledAt = 0; }
  player.clockGen++;
  cmdGuard = { until: now + 3000, track: player.trackId, playing, start: now - progress, progress };
  invalidate(); render(); updateControls();
}
function guardRejects(data, sample) {
  if (!cmdGuard) return false;
  if (performance.now() > cmdGuard.until || !data.item || data.item.id !== cmdGuard.track) { cmdGuard = null; return false; }
  if (!!data.is_playing !== cmdGuard.playing) return true;
  const expected = cmdGuard.playing ? (sample.sentAt + sample.receivedAt) / 2 - cmdGuard.start : cmdGuard.progress;
  if (Math.abs((data.progress_ms || 0) - expected) > 1500) return true;
  cmdGuard = null;
  return false;
}
function needScopes() {
  if (hasControlScopes()) return false;
  toast('Reconnect Spotify once to turn on the controls.');
  showHud();
  return true;
}
async function togglePlay() {
  if (needScopes()) return;
  const wasPlaying = player.playing;
  if (player.trackId) setLocalPlayback(!wasPlaying, Math.max(0, positionMs() - offsetMs));
  try {
    await spotify('PUT', '/me/player/' + (wasPlaying ? 'pause' : 'play'));
  } catch (err) { cmdGuard = null; controlError(err); }
  quickPolls = 3; schedulePoll(400);
}
async function skip(direction) {
  if (needScopes()) return;
  cmdGuard = null;
  try { await spotify('POST', '/me/player/' + direction); } catch (err) { controlError(err); }
  quickPolls = 4; schedulePoll(300);
}
async function seekTo(progress) {
  if (needScopes()) return;
  progress = Math.round(Math.max(0, Math.min(progress, (player.durationMs || Infinity) - 500)));
  setLocalPlayback(player.playing, progress);
  try { await spotify('PUT', '/me/player/seek?position_ms=' + progress); }
  catch (err) { cmdGuard = null; controlError(err); schedulePoll(0); return; }
  quickPolls = 3; schedulePoll(500);
}
// The song position that puts line i on screen: lines show when progress + offset reaches their time.
const lineProgress = (i) => player.lyrics.lines[i].t - offsetMs + 30;
/* A tap on the lyrics while the controls show: find the line tapped (by its text, as every style draws lines
   its own way) and jump there. The current line, or anything that is not a line, returns false. */
const normLine = (t) => (t || '').replace(/\s+/g, ' ').trim().toLowerCase();
function seekToTapped(target) {
  if (player.lyrics.kind !== 'synced') return false;
  const lines = player.lyrics.lines, view = currentView();
  for (let el = target; el && el !== stage; el = el.parentElement) {
    if (el.getAttribute('aria-hidden') === 'true' && el.parentElement !== stage) continue;
    const text = normLine(el.dataset.full || el.querySelector(':scope > .sr')?.textContent || el.textContent);
    if (!text) continue;
    // The nearest line with that text (a chorus repeats: the copy nearest the current line is the one shown).
    for (let d = 0; d < lines.length; d++) {
      for (const i of d ? [view.idx - d, view.idx + d] : [view.idx]) {
        if (i < 0 || i >= lines.length || normLine(lines[i].text || '♪') !== text) continue;
        if (i === view.idx) return false;
        seekTo(lineProgress(i));
        return true;
      }
    }
  }
  return false;
}

/* Lyrics favourites: a private playlist of Jio's, found by name (created on first save). Looked up once per
   visit rather than remembered, so a playlist deleted in Spotify is not written to again. */
const FAV_NAME = 'Lyrics favourites';
const fav = { id: null, ids: null, loading: null };
const apiNext = (page) => page?.next || null;
async function favPlaylist(create) {
  if (fav.id) return fav.id;
  const me = await spotify('GET', '/me');
  for (let url = '/me/playlists?limit=50', n = 0; url && n < 20; n++) {
    const page = await spotify('GET', url);
    const hit = (page?.items || []).find((p) => p && p.name === FAV_NAME && p.owner?.id === me.id);
    if (hit) { fav.id = hit.id; return fav.id; }
    url = apiNext(page);
  }
  if (!create) return null;
  const made = await spotify('POST', '/me/playlists', {
    name: FAV_NAME, public: false, description: 'Songs saved from Lyrical, the lyrics screen.',
  });
  fav.id = made.id; fav.ids = fav.ids || new Set();   // a new playlist is empty
  return fav.id;
}
function favIds() {
  if (fav.ids) return Promise.resolve(fav.ids);
  if (!fav.loading) {
    fav.loading = (async () => {
      const id = await favPlaylist(false);
      const ids = new Set();
      if (id) {
        for (let url = `/playlists/${id}/items?limit=50`, n = 0; url && n < 40; n++) {
          const page = await spotify('GET', url);
          for (const x of page?.items || []) { const t = x?.item || x?.track; if (t?.id) ids.add(t.id); }
          url = apiNext(page);
        }
      }
      fav.ids = ids;
      return ids;
    })().finally(() => { fav.loading = null; });
  }
  return fav.loading;
}
const canSave = (item) => !!item && !item.is_local && /^spotify:track:/.test(item.uri || '');
async function saveCurrent() {
  if (needScopes()) return;
  const item = player.item;
  if (!canSave(item)) { toast(item ? 'Only Spotify songs can be saved, not local files or podcasts.' : 'Nothing playing to save.'); return; }
  const btn = $('btnSave');
  btn.disabled = true;
  try {
    const ids = await favIds();
    if (ids.has(item.id)) toast('Already in ' + FAV_NAME + '.');
    else {
      const id = await favPlaylist(true);
      await spotify('POST', `/playlists/${id}/items`, { uris: [item.uri] });
      ids.add(item.id);
      toast('Saved to ' + FAV_NAME + '.');
    }
  } catch (err) { controlError(err); }
  btn.disabled = false;
  updateControls();
}

/* The controls' state: play or pause, saved or not, or Reconnect when the sign-in predates the controls. */
function updateControls() {
  const ok = hasControlScopes();
  $('hudPlay').hidden = !ok;
  $('btnReconnect').hidden = ok;
  const playing = player.playing && !!player.trackId;
  $('btnPlay').classList.toggle('is-playing', playing);
  $('btnPlay').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('btnPlay').title = playing ? 'Pause' : 'Play';
  const item = player.item, saved = !!(fav.ids && item && fav.ids.has(item.id));
  const btn = $('btnSave');
  $('saveLabel').textContent = saved ? 'Saved' : 'Save';
  btn.setAttribute('aria-label', saved ? 'Saved to Lyrics favourites' : 'Save to Lyrics favourites');
  btn.setAttribute('aria-pressed', String(saved));
  btn.classList.toggle('is-saved', saved);
  if (ok && !fav.ids && !fav.loading && canSave(item)) favIds().then(updateControls, () => {});
}
$('hud').addEventListener('click', (e) => e.stopPropagation());
$('btnPlay').addEventListener('click', () => { showHud(); togglePlay(); });
$('btnPrev').addEventListener('click', () => { showHud(); skip('previous'); });
$('btnNext').addEventListener('click', () => { showHud(); skip('next'); });
$('btnSave').addEventListener('click', () => { showHud(); saveCurrent(); });
$('btnReconnect').addEventListener('click', () => {
  startSignIn().catch((err) => toast('Could not start sign-in: ' + err.message));
});

/* Album art when there are no lyrics (or an instrumental): the cover, large, over a blurred copy of itself. */
const artFailed = new Set();
function coverOf(item, small) {
  const imgs = item?.album?.images || item?.images || item?.show?.images || [];
  if (!imgs.length) return '';
  return (small ? imgs[imgs.length - 1] : imgs[0]).url || '';
}
function showArt(kind) {
  const url = coverOf(player.item);
  if (!url || artFailed.has(url)) { hideArt(); return false; }
  const art = $('art');
  const key = url + '|' + kind + '|' + player.trackId;
  if (art.dataset.key !== key) {
    art.dataset.key = key;
    art.querySelectorAll('img').forEach((img) => { img.src = url; });
    const artists = (player.item?.artists || []).map((a) => a.name).join(', ');
    $('artNote').textContent = kind === 'instrumental' ? 'Instrumental' : 'No lyrics found';
    $('artTitle').textContent = player.item?.name || '';
    $('artArtist').textContent = artists;
  }
  if (art.hidden) { art.hidden = false; root.classList.add('has-art'); }
  return true;
}
function hideArt() {
  const art = $('art');
  if (art.hidden) return;
  art.hidden = true; root.classList.remove('has-art');
}
$('artCover').addEventListener('error', () => {
  const url = $('artCover').getAttribute('src');
  if (!url) return;
  artFailed.add(url); hideArt(); $('art').dataset.key = '';
  invalidate(); render();
});

/* Up next: a panel like Style's (beside the lyrics, which keep playing), with Spotify's queue and every line of
   the song; tapping a line jumps there. */
const songOpen = () => !$('songSheet').hidden;
const song = { key: '', idx: -2, queueAt: 0, queueTrack: null, scrolledAt: -1e9 };
function openSong() {
  if (songOpen()) return;
  closeChooser();
  hideHud();
  $('songSheet').hidden = false;
  root.classList.add('show-cursor', 'panel-open');
  $('btnSong').setAttribute('aria-expanded', 'true');
  song.key = ''; song.idx = -2;
  syncShape(); invalidate(); render();
  loadQueue();
  $('btnSongDone').focus({ preventScroll: true });
}
function closeSong() {
  if (!songOpen()) return;
  const hadFocus = $('songSheet').contains(document.activeElement);
  $('songSheet').hidden = true;
  root.classList.remove('show-cursor', 'panel-open');
  $('btnSong').setAttribute('aria-expanded', 'false');
  syncShape(); invalidate(); render();
  if (hadFocus) document.activeElement.blur();
}
function itemRow(item, tag = 'li') {
  const row = document.createElement(tag);
  row.className = 'q-row';
  const src = coverOf(item, true);
  const img = document.createElement(src ? 'img' : 'span');
  img.className = 'q-art';
  if (src) { img.src = src; img.alt = ''; img.loading = 'lazy'; }
  const text = document.createElement('span');
  text.className = 'q-text';
  const name = document.createElement('strong');
  name.textContent = item?.name || 'Unknown';
  const by = document.createElement('span');
  by.textContent = (item?.artists || []).map((a) => a.name).join(', ') || item?.show?.name || '';
  text.append(name, by);
  row.append(img, text);
  return row;
}
async function loadQueue() {
  song.queueAt = performance.now(); song.queueTrack = player.trackId;
  const list = $('queueList'), note = $('queueNote');
  try {
    const data = await spotify('GET', '/me/player/queue');
    const items = (data?.queue || []).filter(Boolean).slice(0, 10);
    list.replaceChildren(...items.map((it) => itemRow(it)));
    note.textContent = items.length ? '' : 'Nothing queued.';
  } catch (err) {
    list.replaceChildren();
    note.textContent = err.status === 404 || !player.trackId ? 'Nothing playing.' : 'Could not load the queue.';
    if (err.code === 'signed_out') controlError(err);
  }
}
function refreshSongPanel() {
  const L = player.lyrics;
  // A new song: the queue has moved on as well.
  if (song.queueTrack !== player.trackId && performance.now() - song.queueAt > 1500) loadQueue();
  const key = [player.trackId, L.kind, L.lines?.length || 0, offsetMs].join('|');
  const box = $('songLines'), note = $('songLinesNote');
  if (key !== song.key) {
    song.key = key; song.idx = -2;
    const lines = L.kind === 'synced' || L.kind === 'plain' ? L.lines : [];
    box.replaceChildren(...lines.map((ln, i) => {
      const b = document.createElement(L.kind === 'synced' ? 'button' : 'p');
      b.className = 'jump';
      b.textContent = ln.text || '♪';
      if (L.kind === 'synced') { b.type = 'button'; b.dataset.line = String(i); }
      return b;
    }));
    note.textContent = L.kind === 'synced' ? 'Tap a line to jump to it.' :
      L.kind === 'plain' ? 'These lyrics are not timed, so they cannot jump to a line.' :
      L.kind === 'loading' ? 'Finding the lyrics…' : L.kind === 'instrumental' ? 'Instrumental.' : 'No lyrics for this song.';
  }
  if (L.kind !== 'synced') return;
  const idx = currentView().idx;
  if (idx === song.idx) return;
  box.querySelector('[aria-current]')?.removeAttribute('aria-current');
  const cur = box.children[idx];
  if (cur) {
    cur.setAttribute('aria-current', 'true');
    // Keep the current line in view, unless the list was scrolled by hand in the last few seconds.
    const first = song.idx === -2;
    if (first || performance.now() - song.scrolledAt > 5000) {
      // Scroll the list itself (not the panel), with the current line in the middle.
      box.scrollTo({ top: cur.offsetTop - box.clientHeight / 2 + cur.offsetHeight / 2, behavior: first || reducedMotion.matches ? 'instant' : 'smooth' });
    }
  }
  song.idx = idx;
}
$('btnSong').addEventListener('click', (e) => { e.stopPropagation(); openSong(); });
$('btnSongDone').addEventListener('click', (e) => { e.stopPropagation(); closeSong(); });
$('songSheet').addEventListener('click', (e) => {
  e.stopPropagation();
  const b = e.target.closest('button[data-line]');
  if (b && player.lyrics.kind === 'synced') seekTo(lineProgress(Number(b.dataset.line)));
});
['wheel', 'touchmove'].forEach((t) => $('songSheet').addEventListener(t, () => { song.scrolledAt = performance.now(); }, { passive: true }));
$('btnRefreshQueue').addEventListener('click', (e) => { e.stopPropagation(); loadQueue(); });

/* ---------- Set-up screen ---------- */
function showSetup(errorText = '') {
  closeChooser(); closeSong(); hideArt();
  clearTimeout(pollTimer);
  stage.replaceChildren(); setMessage('');
  hideHud();
  const hasId = !!clientId() && !editingClientId;
  $('clientBlock').hidden = hasId;
  $('btnChangeId').hidden = !hasId;
  $('setupIntro').textContent = hasId
    ? 'Connect your Spotify account to show lyrics for whatever you are playing.'
    : "One-off set-up. Paste the Client ID from your Spotify developer app, and add the redirect URI below to that app's settings.";
  $('clientId').value = editingClientId ? '' : clientId();
  $('redirectUri').textContent = redirectUri();
  $('setupError').textContent = errorText;
  $('setup').hidden = false;
  document.documentElement.classList.add('in-setup');
}
$('btnCopy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(redirectUri()); $('btnCopy').textContent = 'Copied'; }
  catch { $('btnCopy').textContent = 'Select and copy'; }
});
$('btnChangeId').addEventListener('click', () => {
  store.del(KEY.tokens); store.del(KEY.cache);
  editingClientId = true;
  showSetup();
});
$('btnConnect').addEventListener('click', () => {
  if (editingClientId || !clientId()) {
    const id = $('clientId').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(id)) { $('setupError').textContent = 'That does not look like a Client ID (it should be 32 letters and numbers).'; return; }
    store.set(KEY.clientId, id);
    editingClientId = false;
  }
  startSignIn().catch((err) => { $('setupError').textContent = 'Could not start sign-in: ' + err.message; });
});

/* ---------- Start ---------- */
async function main() {
  updateOffsetLabel();
  refreshFsButton();
  if (!window.isSecureContext || !crypto.subtle) {
    showSetup('This page must be opened over HTTPS for Spotify sign-in to work.');
    return;
  }
  try {
    await handleCallback();
  } catch (err) {
    showSetup(err.message);
    return;
  }
  if (!clientId() || !store.json(KEY.tokens)) { showSetup(); return; }
  $('setup').hidden = true;
  document.documentElement.classList.remove('in-setup');
  started = true;
  setMessage('Connecting…');
  keepAwake();
  poll();
  setInterval(() => { if (!document.hidden) render(); }, 250);   // nothing to draw while the screen is off
  // A rotation fires several resize events: rebuild once per frame, not once per event.
  window.addEventListener('resize', relayout);
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/lyrics/sw.js', { scope: '/lyrics/' }).catch(() => {});
main();
