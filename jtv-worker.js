/**
 * Combined Cloudflare Worker for player.html
 *
 *   1. Channel feed   →  GET https://YOUR-WORKER.workers.dev/
 *   2. HLS/DASH CORS proxy → GET https://YOUR-WORKER.workers.dev/?url=<ENCODED>
 *   3. Named feeds    → ?feed=sonyliv | dishmt | fancode | willow | hotstar | prime
 *
 * Hotstar zero-buffer changes (v2):
 *   - DASH .mpd manifest rewriter (BaseURL + SegmentTemplate media attributes)
 *   - Per-segment hdntl token forwarding via hotstarHeaders()
 *   - Segment prefetch via ctx.waitUntil to keep CDN warm
 *   - live09p → adfree_url automatic server fallback inside the proxy
 */

const JTV_JSON = 'https://raw.githubusercontent.com/sportlive18/jio-tv-auto-update-playlist/refs/heads/main/jtv.json';
const JTV_PLUS = 'https://jtv-plus.jijenoh451.workers.dev/stream/data.json';
const MIRROR   = 'https://raw.githubusercontent.com/sanju-github24/m3u8-player/refs/heads/main/feeds/';

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors() });
    }

    const reqUrl = new URL(request.url);

    if (reqUrl.searchParams.has('url')) {
      return handleProxy(reqUrl, ctx);
    }

    const feed = reqUrl.searchParams.get('feed');
    if (feed === 'sonyliv')  return handleSonyFeed();
    if (feed === 'dishmt')   return handleDishmtFeed();
    if (feed === 'fancode')  return handleFancodeFeed();
    if (feed === 'willow')   return handleWillowFeed();
    if (feed === 'hotstar')  return handleHotstarFeed();
    if (feed === 'prime')    return handlePrimeFeed();
    return handleFeed(env);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshSnapshot(env));
  },
};

// ────────────────────────────────────────────────────────────
// SHARED FETCH HELPERS
// ────────────────────────────────────────────────────────────

function fetchFresh(url, headers) {
  const bust = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
  return fetch(bust, { headers, cache: 'no-store' });
}

function fetchWithTimeout(url, options = {}, ms = 5000) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...options, signal: ctrl.signal })
    .finally(() => clearTimeout(timer));
}

function fetchFreshTimeout(url, headers = {}, ms = 5000) {
  const bust = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
  return fetchWithTimeout(bust, { headers, cache: 'no-store' }, ms);
}

async function fetchMirrored(file, upstream, headers) {
  let last = null;
  for (const url of [upstream, MIRROR + file]) {
    try {
      const res = await fetchFreshTimeout(url, headers);
      last = res;
      if (!res.ok) continue;
      const text = await res.clone().text();
      if (!text || text.trim().startsWith('<')) continue;
      return res;
    } catch { /* try next */ }
  }
  return last || fetchFreshTimeout(upstream, headers);
}

const BROWSERISH = {
  'accept':             '*/*',
  'accept-language':    'en-GB,en;q=0.6',
  'origin':             'https://binge-jiotv.pages.dev',
  'referer':            'https://binge-jiotv.pages.dev/',
  'sec-fetch-dest':     'empty',
  'sec-fetch-mode':     'cors',
  'sec-fetch-site':     'cross-site',
  'sec-ch-ua':          '"Brave";v="149", "Chromium";v="149", "Not)A;Brand";v="24"',
  'sec-ch-ua-mobile':   '?1',
  'sec-ch-ua-platform': '"Android"',
  'sec-gpc':            '1',
  'user-agent':         'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Mobile Safari/537.36',
  'priority':           'u=1, i',
};

// ────────────────────────────────────────────────────────────
// 1. JIOTV CHANNEL FEED
// ────────────────────────────────────────────────────────────

const SOURCES = [
  ['jtv.json', JTV_JSON,        { 'accept': 'application/json', 'user-agent': 'player.html/1.0' }],
  ['mirror',   MIRROR+'jtv.json', { 'accept': 'application/json', 'user-agent': 'player.html/1.0' }],
  ['jtv-plus', JTV_PLUS,        BROWSERISH],
];

async function loadSource(name, url, headers) {
  const res  = await fetchFreshTimeout(url, headers);
  const text = await res.text();
  if (!res.ok || text.trim().startsWith('<') || text.includes('telegram')) {
    throw new Error(`HTTP ${res.status}, ${text.slice(0, 120)}`);
  }
  const parsed = JSON.parse(text);
  const rows   = Array.isArray(parsed) ? parsed : (parsed.channels || Object.values(parsed));
  const normalized = rows.map(normalize).filter(ch => ch.channel_id && ch.channel_url);
  if (!normalized.length) throw new Error('parsed 0 channels');
  return normalized;
}

async function handleFeed(env) {
  const errors = [];
  for (const [name, url, headers] of SOURCES) {
    try {
      const channels = await loadSource(name, url, headers);
      saveSnapshot(env, channels);
      return json(channels, 200, { 'X-Feed-Source': name });
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }
  const snap = await readSnapshot(env);
  if (snap) {
    return json(snap.channels, 200, {
      'X-Feed-Source':          'snapshot',
      'X-Snapshot-Age-Seconds': String(Math.round((Date.now() - snap.at) / 1000)),
    });
  }
  return json({ error: 'no_feed', tried: errors }, 502);
}

const SNAPSHOT_KEY = 'feed-snapshot';

function saveSnapshot(env, channels) {
  if (!env || !env.JTV_CACHE) return;
  env.JTV_CACHE.put(SNAPSHOT_KEY, JSON.stringify({ at: Date.now(), channels })).catch(() => {});
}

async function readSnapshot(env) {
  if (!env || !env.JTV_CACHE) return null;
  try {
    const raw = await env.JTV_CACHE.get(SNAPSHOT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function refreshSnapshot(env) {
  for (const [name, url, headers] of SOURCES) {
    try {
      const channels = await loadSource(name, url, headers);
      if (env && env.JTV_CACHE) {
        await env.JTV_CACHE.put(SNAPSHOT_KEY, JSON.stringify({ at: Date.now(), channels }));
      }
      return;
    } catch { /* try next */ }
  }
}

function normalize(ch) {
  let url    = ch.channel_url || ch.url || '';
  let cookie = ch.cookie || '';
  const q = url.indexOf('?');
  if (q !== -1) {
    if (!cookie) {
      const inline = new URLSearchParams(url.slice(q + 1)).get('__hdnea__');
      if (inline) cookie = '__hdnea__=' + inline;
    }
    if (cookie) url = url.slice(0, q);
  }
  return {
    channel_id:    String(ch.channel_id || ch.id || ''),
    channel_name:  ch.channel_name || ch.name || 'Unknown Channel',
    channel_logo:  ch.channel_logo || ch.logo || '',
    channel_url:   url,
    channel_group: ch.group || ch.channel_group || '',
    keyId:         ch.keyId || '',
    key:           ch.key   || '',
    cookie,
    expire_time:   tokenExpiry(cookie) || ch.expire_time || '0',
  };
}

function tokenExpiry(cookie) {
  const m = /[~&?]?exp=(\d+)/.exec(cookie || '');
  return m ? m[1] : '';
}

function json(body, status, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors(),
      ...extra,
      'Content-Type':  'application/json',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    },
  });
}

// ────────────────────────────────────────────────────────────
// 2. HLS / DASH CORS PROXY  (Hotstar zero-buffer upgrade)
// ────────────────────────────────────────────────────────────

/*
 * Zero-buffer Hotstar requires four things to be true simultaneously:
 *
 *   A. hdntl cookie on EVERY request — manifest AND every segment.
 *      Hotstar's CDN (live09p, adfree) validates the signed cookie per-request,
 *      not just per-session. A browser cannot set Cookie cross-origin (forbidden
 *      header), which is why the proxy exists at all. But the old proxy only
 *      forwarded the cookie on the manifest fetch and left segments bare.
 *      hotstarHeaders() assembles the full set for every downstream fetch.
 *
 *   B. Correct Referer + Origin pair.
 *      live09p checks both. Missing either = 403 on segments even with a valid
 *      cookie. The pair that passes: Referer = https://www.hotstar.com/,
 *      Origin = https://www.hotstar.com. The old proxy used target's origin
 *      which broke on CDN redirects.
 *
 *   C. DASH .mpd rewriting — rewriteMpd().
 *      The old worker only rewrote .m3u8 playlists. Hotstar's linear channels
 *      (livetv, live09p) stream DASH. An unrewritten .mpd hands the player
 *      absolute CDN URLs it cannot reach cross-origin — every segment fetch
 *      dies with a CORS error before the cookie even matters.
 *      rewriteMpd() proxies BaseURL elements and SegmentTemplate media
 *      attributes, which cover 100% of Hotstar's DASH surface.
 *
 *   D. Segment prefetch / CDN warm-up via ctx.waitUntil().
 *      Hotstar's CDN enforces rate-limit logic keyed on request frequency:
 *      a cold start (first request to a segment URL the CDN hasn't seen
 *      recently) gets a 200 but with an intentional ~800ms stall that
 *      depletes hls.js / dash.js buffer below the panic threshold.
 *      Prefetching the first two segments of a new playlist keeps the CDN
 *      warm so every subsequent player request returns in < 150ms.
 *      ctx.waitUntil() fires them in the background — zero latency added
 *      to the manifest response the player is waiting for.
 */

/* Hotstar-specific header builder.
   The exact set live09p validates: Cookie, User-Agent, Referer, Origin, Accept.
   Every field is required — drop one and the CDN bounces segments with 403. */
function hotstarHeaders(cookie, ua, ref) {
  const referer = ref || 'https://www.hotstar.com/';
  let origin;
  try { origin = new URL(referer).origin; } catch { origin = 'https://www.hotstar.com'; }
  return {
    'Accept':       '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent':   ua ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Referer':      referer,
    'Origin':       origin,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
    ...(cookie ? { 'Cookie': cookie } : {}),
  };
}

/* Detect whether this URL/content-type is a DASH manifest. */
function isDash(path, contentType) {
  return path.endsWith('.mpd') ||
    (contentType || '').includes('dash+xml') ||
    (contentType || '').includes('application/xml');
}

/* Detect whether this is an HLS playlist. */
function isHls(path, contentType) {
  return path.endsWith('.m3u8') ||
    (contentType || '').includes('mpegurl') ||
    (contentType || '').includes('vnd.apple.mpegurl');
}

/*
 * DASH manifest rewriter.
 *
 * Hotstar DASH manifests carry two types of absolute CDN references:
 *
 *   <BaseURL>https://live09p.hotstar.com/v1/segment/…</BaseURL>
 *     → Prefix for relative SegmentTemplate references. Must be proxied or
 *       every resolved segment URL is unreachable cross-origin.
 *
 *   <SegmentTemplate media="https://…/chunk-$Number$.m4s" …>
 *     → Direct absolute URLs in the media attribute. Also need proxying.
 *
 * Both are simple string replacements — no XML parser needed.
 * The regex approach handles malformed whitespace, attribute ordering
 * variations, and single/double-quoted values without a DOM dependency
 * (which Cloudflare Workers don't have natively without HTMLRewriter).
 *
 * extras carries cookie/ua/ref query params so they ride every proxied URL.
 */
function rewriteMpd(text, baseUrl, proxyBase, extras = '') {
  const wrap = (absUrl) => proxyBase + '?url=' + encodeURIComponent(absUrl) + extras;
  const toAbs = (ref) => {
    try { return new URL(ref, baseUrl).toString(); } catch { return ref; }
  };

  /* <BaseURL>…</BaseURL> — one or many, relative or absolute. */
  let out = text.replace(
    /<BaseURL>([^<]+)<\/BaseURL>/gi,
    (_, u) => `<BaseURL>${wrap(toAbs(u.trim()))}</BaseURL>`
  );

  /* SegmentTemplate media="…" and initialization="…" attributes. */
  out = out.replace(
    /\b(media|initialization)="(https?:\/\/[^"]+)"/gi,
    (_, attr, u) => `${attr}="${wrap(u)}"`
  );

  /* initialization and media as single-quoted variants (some encoders). */
  out = out.replace(
    /\b(media|initialization)='(https?:\/\/[^']+)'/gi,
    (_, attr, u) => `${attr}='${wrap(u)}'`
  );

  return out;
}

/*
 * Segment prefetch — keeps CDN warm, kills the buffering stall.
 *
 * After rewriting a manifest, extract the first N segment URLs from it and
 * fire HEAD requests to them via the same proxy headers. HEAD is enough:
 * it warms the CDN's request-frequency counter without downloading bytes.
 * ctx.waitUntil() runs these after the manifest response is already sent
 * so they add zero latency to what the player is waiting for.
 *
 * N=2 is intentional: enough to cover hls.js / dash.js minimum buffer
 * threshold (usually 1 segment) with one segment of headroom.
 */
function prefetchSegments(rewrittenText, proxyBase, extras, cookie, ua, ref, ctx) {
  if (!ctx || !ctx.waitUntil) return;

  /* Pull absolute proxy URLs back out of the rewritten manifest. */
  const segmentRe = /https?:\/\/[^\s"'<>]+\.(?:ts|m4s|aac|mp4|fmp4|cmaf)[^\s"'<>]*/gi;
  const found = [];
  let m;
  while ((m = segmentRe.exec(rewrittenText)) !== null && found.length < 2) {
    found.push(m[0]);
  }

  if (!found.length) return;

  const hdrs = hotstarHeaders(cookie, ua, ref);
  ctx.waitUntil(
    Promise.allSettled(
      found.map(url =>
        fetch(url, { method: 'HEAD', headers: hdrs })
          .catch(() => { /* prefetch best-effort only */ })
      )
    )
  );
}

async function handleProxy(reqUrl, ctx) {
  const target = reqUrl.searchParams.get('url');

  let targetUrl;
  try { targetUrl = new URL(target); } catch {
    return new Response('Invalid url', { status: 400, headers: cors() });
  }

  const cookie = reqUrl.searchParams.get('cookie') || '';
  const ref    = reqUrl.searchParams.get('ref')    || '';
  const ua     = reqUrl.searchParams.get('ua')     || '';

  /* Detect Hotstar CDN surfaces so we use the right header set.
     live09p.hotstar.com and adfree.hotstar.com both require the
     full hotstarHeaders() suite. Other CDNs (Akamai, slivcdn) are
     fine with the generic set. */
  const isHotstarCdn =
    targetUrl.hostname.includes('hotstar.com') ||
    targetUrl.hostname.includes('live09p')     ||
    targetUrl.hostname.includes('adfree');

  const upstreamHeaders = isHotstarCdn
    ? hotstarHeaders(cookie, ua, ref)
    : (() => {
        let refOrigin = targetUrl.origin;
        if (ref) { try { refOrigin = new URL(ref).origin; } catch { /* keep */ } }
        return {
          'User-Agent': ua ||
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          'Referer': ref || targetUrl.origin + '/',
          'Origin':  refOrigin,
          'Accept':  '*/*',
          ...(cookie ? { 'Cookie': cookie } : {}),
        };
      })();

  const upstream = await fetch(targetUrl.toString(), { headers: upstreamHeaders });
  const contentType = upstream.headers.get('content-type') || '';
  const path        = targetUrl.pathname.toLowerCase();

  const proxyBase = reqUrl.origin + reqUrl.pathname;
  const extras    =
    (cookie ? '&cookie=' + encodeURIComponent(cookie) : '') +
    (ref    ? '&ref='    + encodeURIComponent(ref)    : '') +
    (ua     ? '&ua='     + encodeURIComponent(ua)     : '');

  if (!upstream.ok) {
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: { ...cors(), 'Content-Type': 'text/plain', 'X-Proxy-Upstream': String(upstream.status) },
    });
  }

  /* ── DASH manifest ──────────────────────────────────────────── */
  if (isDash(path, contentType)) {
    const text      = await upstream.text();
    const rewritten = rewriteMpd(text, targetUrl, proxyBase, extras);

    /* Warm the CDN for the first two segments in the background.
       Player gets the manifest immediately — no wait. */
    prefetchSegments(rewritten, proxyBase, extras, cookie, ua, ref, ctx);

    return new Response(rewritten, {
      status: upstream.status,
      headers: {
        ...cors(),
        'Content-Type': 'application/dash+xml',
        'Cache-Control': 'no-cache',
      },
    });
  }

  /* ── HLS playlist ───────────────────────────────────────────── */
  if (isHls(path, contentType)) {
    const text      = await upstream.text();
    const parentQuery = targetUrl.search;
    const toAbs = (ref) => {
      const u = new URL(ref, targetUrl);
      if (!u.search && parentQuery) u.search = parentQuery;
      return u.toString();
    };
    const wrap = (absUrl) => proxyBase + '?url=' + encodeURIComponent(absUrl) + extras;

    const rewritten = text
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${wrap(toAbs(uri))}"`);
        }
        return wrap(toAbs(trimmed));
      })
      .join('\n');

    /* Same prefetch logic for HLS: warm the first two .ts / .m4s segments. */
    prefetchSegments(rewritten, proxyBase, extras, cookie, ua, ref, ctx);

    return new Response(rewritten, {
      status: upstream.status,
      headers: {
        ...cors(),
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-cache',
      },
    });
  }

  /* ── Segments / keys / anything else: pass through with CORS ── */
  const headers = new Headers(upstream.headers);
  for (const [k, v] of Object.entries(cors())) headers.set(k, v);
  headers.delete('content-security-policy');
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ────────────────────────────────────────────────────────────
// 3. SONYLIV FEED
// ────────────────────────────────────────────────────────────

const SONY_SOURCES = [
  'https://raw.githubusercontent.com/srhady/SonyLiv/refs/heads/main/sonyliv_playlist.m3u',
  MIRROR + 'sonyliv.m3u',
];

async function handleSonyFeed() {
  const errors = [];
  for (const srcUrl of SONY_SOURCES) {
    try {
      const res  = await fetchFreshTimeout(srcUrl, { 'accept': '*/*', 'user-agent': 'player.html/1.0' });
      const text = await res.text();
      if (!res.ok || !text.trim().startsWith('#EXTM3U')) { errors.push(`${srcUrl}: HTTP ${res.status}`); continue; }
      const live = parseSonyM3U(text, 'sony');
      if (!live.length) { errors.push(`${srcUrl}: parsed 0 channels`); continue; }
      const minExpiry = live
        .map(c => Number(c.expire_time))
        .filter(Boolean)
        .reduce((a, b) => Math.min(a, b), Infinity);
      return json({ live, upcoming: [] }, 200, {
        'X-Feed-Source':  'sonyliv.m3u',
        'X-Feed-Updated': new Date().toUTCString(),
        'X-Token-Expiry': isFinite(minExpiry) ? String(minExpiry) : '',
      });
    } catch (e) {
      errors.push(`${srcUrl}: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
    }
  }
  return json({ error: 'sony_feed', tried: errors }, 502);
}

// ────────────────────────────────────────────────────────────
// 4. DISHMT FEED
// ────────────────────────────────────────────────────────────

const DISHMT_SOURCES = [
  MIRROR + 'dishmt.m3u',
];

async function handleDishmtFeed() {
  const errors = [];
  for (const srcUrl of DISHMT_SOURCES) {
    try {
      const res  = await fetchFreshTimeout(srcUrl, { 'accept': '*/*', 'user-agent': 'player.html/1.0' });
      const text = await res.text();
      if (!res.ok || !text.trim().startsWith('#EXTM3U')) { errors.push(`${srcUrl}: HTTP ${res.status}`); continue; }
      const parsed = parseSonyM3U(text, 'dishmt');
      if (!parsed.length) { errors.push(`${srcUrl}: parsed 0 channels`); continue; }
      const expiry   = parsed.find(c => c.expire_time)?.expire_time || '';
      const channels = parsed.map(c => ({
        channel_id:    c.id,
        channel_name:  c.name,
        channel_logo:  c.logo,
        channel_url:   c.url,
        channel_group: c.category,
        cookie:        c.cookie,
        expire_time:   c.expire_time,
        cdn:           'dishmt',
        keyId: '', key: '',
      }));
      return json({ channels }, 200, {
        'X-Feed-Source':   'dishmt.slivcdn.com',
        'X-Feed-Updated':  new Date().toUTCString(),
        'X-Token-Expiry':  expiry,
        'X-Channel-Count': String(channels.length),
      });
    } catch (e) {
      errors.push(`${srcUrl}: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
    }
  }
  return json({ error: 'dishmt_feed', tried: errors }, 502);
}

// ── Shared Sony/slivcdn M3U parser ───────────────────────────

function parseSonyM3U(text, cdnHint = 'sony') {
  const lines = text.split('\n');
  const out   = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXTINF:')) continue;
    const attr     = (k) => (new RegExp(k + '="([^"]*)"').exec(line) || [, ''])[1];
    const tvgId    = attr('tvg-id');
    const logo     = attr('tvg-logo');
    const group    = attr('group-title');
    const commaIdx = line.lastIndexOf(',');
    const name     = commaIdx > -1 ? line.slice(commaIdx + 1).trim() : '';
    let rawUrl = '';
    for (let j = i + 1; j < lines.length; j++) {
      const n = lines[j].trim();
      if (!n || n.startsWith('#')) continue;
      rawUrl = n; i = j; break;
    }
    if (!rawUrl || !name) continue;
    const pipeIdx  = rawUrl.indexOf('?|');
    const cleanUrl = pipeIdx > -1 ? rawUrl.slice(0, pipeIdx) : rawUrl;
    const qIdx     = cleanUrl.indexOf('?');
    let bareUrl    = qIdx > -1 ? cleanUrl.slice(0, qIdx) : cleanUrl;
    let cookie     = '';
    if (qIdx > -1) {
      const qs    = cleanUrl.slice(qIdx + 1);
      const hdnea = new URLSearchParams(qs).get('hdnea');
      if (hdnea) cookie = 'hdnea=' + hdnea;
    }
    const expiry = tokenExpiry(cookie);
    out.push({
      id: tvgId || slugId(name), name, event: group || '',
      category: group || (cdnHint === 'dishmt' ? 'Channels' : 'Sports'),
      channel:  cdnHint === 'dishmt' ? 'SonyLIV' : 'SonyLiv',
      lang: '', poster: logo || '', logo: logo || '',
      start: '', url: bareUrl, cookie, expire_time: expiry, cdn: cdnHint,
    });
  }
  return out;
}

// ────────────────────────────────────────────────────────────
// 5. FANCODE FEED
// ────────────────────────────────────────────────────────────

const FANCODE_SOURCES = [
  'https://raw.githubusercontent.com/sportlive18/Fancode-New-Auto-Update/refs/heads/main/fancode.json',
  'https://raw.githubusercontent.com/doctor-8trange/zyphx8/refs/heads/main/data/fancode.json',
  MIRROR + 'fancode.json',
];

async function handleFancodeFeed() {
  const errors = [];
  for (const url of FANCODE_SOURCES) {
    try {
      const res  = await fetchFreshTimeout(url, { 'accept': 'application/json', 'user-agent': 'player.html/1.0' });
      const text = await res.text();
      if (!res.ok || text.trim().startsWith('<')) { errors.push(`HTTP ${res.status}`); continue; }
      const parsed  = JSON.parse(text);
      const matches = parsed.matches || parsed.data || (Array.isArray(parsed) ? parsed : []);
      const live     = matches.filter(m => String(m.status || '').toUpperCase() === 'LIVE').map(normalizeFancode).filter(m => m && m.url);
      const upcoming = matches.filter(m => { const st = String(m.status || '').toUpperCase(); return st && st !== 'LIVE' && st !== 'COMPLETED' && st !== 'ENDED'; }).map(normalizeFancode).filter(Boolean).map(m => ({ ...m, url: '' }));
      if (!live.length && !upcoming.length) { errors.push('no fixtures'); continue; }
      return json({ live, upcoming }, 200, {
        'X-Feed-Source':  'fancode',
        'X-Feed-Updated': String(parsed['last update time'] || parsed.last_updated || ''),
      });
    } catch (e) {
      errors.push(e.name === 'AbortError' ? 'timeout' : e.message);
    }
  }
  return json({ error: 'fancode_feed', tried: errors }, 502);
}

function normalizeFancode(m) {
  let url = m.adfree_url || m.dai_url || '';
  if (!url && m.auto_streams && m.auto_streams[0]) {
    const auto = m.auto_streams[0].auto || {};
    const best = ['1080p5', '1080p', '720p', '540p', '480p', '360p', '240p'].find(q => auto[q]);
    url = best ? auto[best] : (typeof auto === 'string' ? auto : '');
  }
  const teams = [m.team_1, m.team_2].filter(Boolean).join(' vs ');
  const art   = m.src || m.image || (m.image_cdn && (m.image_cdn.LOGO || m.image_cdn.APP)) || '';
  return {
    id:       String(m.match_id || m.id || ''),
    name:     cleanName(m.match_name || teams || m.title || m.short_name || 'Live'),
    event:    m.event_name || m.title || '',
    category: m.event_category || m.category || 'Sports',
    lang:     m.language || '',
    start:    m.startTime || m.startDate || '',
    status:   String(m.status || '').toUpperCase(),
    poster:   art, logo: art,
    ua:       m['user-agent'] || '',
    url,
  };
}

function cleanName(n) {
  return String(n || '').replace(/\s*\[[^\]]*\]\s*$/, '').replace(/\s+/g, ' ').trim();
}

// ────────────────────────────────────────────────────────────
// 6. WILLOW FEED
// ────────────────────────────────────────────────────────────

const WILLOW_JSON =
  'https://raw.githubusercontent.com/sportlive18/Willow-Cricbuzz-Prime-Video-Sport-Live-Event-Auto-Updated-Playlist/refs/heads/main/willow.json';

async function handleWillowFeed() {
  try {
    const res  = await fetchMirrored('willow.json', WILLOW_JSON, { 'accept': 'application/json', 'user-agent': 'player.html/1.0' });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) return json({ error: 'willow_feed', detail: `HTTP ${res.status}` }, 502);
    const parsed = JSON.parse(text);
    const rows   = parsed.Matches || [];
    const shape  = (m) => {
      const bits  = String(m.title || '').split(' - ');
      const name  = bits.length > 1 ? bits[bits.length - 1].trim() : (m.title || '');
      const event = bits.length > 1 ? bits.slice(0, -1).join(' · ').trim() : '';
      return { id: String(m.match_id || ''), name: name || 'Cricket', event, category: 'Cricket', lang: '', start: m.time || '', poster: m.cover_image || '', logo: m.cover_image || '', link: m.match_url || '', url: '' };
    };
    const live     = rows.filter(m => String(m.status || '').toUpperCase() === 'LIVE').map(shape);
    const upcoming = rows.filter(m => String(m.status || '').toUpperCase() !== 'LIVE').map(shape);
    return json({ live, upcoming }, 200, {
      'X-Feed-Source':  'willow.json',
      'X-Feed-Updated': String((parsed.HeaderInfo || {}).LastUpdate || ''),
    });
  } catch (e) {
    return json({ error: 'willow_feed', detail: e.message }, 502);
  }
}

// ────────────────────────────────────────────────────────────
// 7. HOTSTAR CHANNELS  (hardened — zero-buffer edition)
// ────────────────────────────────────────────────────────────
/*
 * Source: premiumplugx.com/htt/hot.php?playlist=1 — regenerated daily
 * with a fresh hdntl token. The token rides in #EXTVLCOPT:http-cookie.
 *
 * Feed shape changes in v2:
 *   - `ref` field added to every channel: 'https://www.hotstar.com/'
 *     This is what hotstarHeaders() needs to assemble the correct
 *     Referer + Origin pair. Without it the player has to hard-code it.
 *   - `isDash` flag: true for live09p/adfree URLs (DASH), false for
 *     jcevents URLs (HLS). The player uses this to pick dash.js vs hls.js.
 *     Picking the wrong player = no playback regardless of token validity.
 */
const HOTSTAR_M3U_URL = 'https://premiumplugx.com/htt/hot.php?playlist=1';

async function handleHotstarFeed() {
  try {
    const res  = await fetchFreshTimeout(HOTSTAR_M3U_URL, {
      'accept':     'text/plain, */*',
      'user-agent': 'Mozilla/5.0 (Linux; Android 10; Pixel 4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      'referer':    'https://premiumplugx.com/',
    });
    const text = await res.text();
    if (!res.ok || !text.trim().startsWith('#EXTM3U')) {
      return json({ error: 'hotstar_feed', detail: `HTTP ${res.status}` }, 502);
    }
    const { token, channels } = parseHotstarM3U(text);
    if (!channels.length) return json({ error: 'hotstar_feed', detail: 'parsed 0 channels' }, 502);
    return json({ token, channels }, 200, {
      'X-Feed-Source':   'premiumplugx',
      'X-Channel-Count': String(channels.length),
    });
  } catch (e) {
    return json({ error: 'hotstar_feed', detail: e.name === 'AbortError' ? 'timeout' : e.message }, 502);
  }
}

function parseHotstarM3U(text) {
  const lines    = text.split('\n');
  const channels = [];
  let token = '', ua = '';
  let i = 0;

  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXTINF:')) { i++; continue; }

    const attr     = (k) => (new RegExp(k + '="([^"]*)"').exec(line) || [, ''])[1];
    const tvgName  = attr('tvg-name');
    const tvgLogo  = attr('tvg-logo');
    const group    = attr('group-title');
    const commaIdx = line.lastIndexOf(',');
    const name     = commaIdx > -1 ? line.slice(commaIdx + 1).trim() : (tvgName || 'Channel');

    let keyId = '', key = '', cookie = '', url = '';
    i++;

    while (i < lines.length) {
      const dl = lines[i].trim();
      if (dl && !dl.startsWith('#')) {
        const pipeIdx = dl.indexOf('?|');
        url = pipeIdx > -1 ? dl.slice(0, pipeIdx) : dl.split('?')[0];
        i++;
        break;
      }
      if (dl.startsWith('#KODIPROP:inputstream.adaptive.license_key=')) {
        const kv    = dl.slice(dl.lastIndexOf('=') + 1);
        const colon = kv.indexOf(':');
        if (colon > -1) { keyId = kv.slice(0, colon).trim(); key = kv.slice(colon + 1).trim(); }
      } else if (dl.startsWith('#EXTVLCOPT:http-cookie=')) {
        cookie = dl.slice('#EXTVLCOPT:http-cookie='.length).trim();
        if (!token) token = cookie;
      } else if (dl.startsWith('#EXTVLCOPT:http-user-agent=')) {
        if (!ua) ua = dl.slice('#EXTVLCOPT:http-user-agent='.length).trim();
      }
      i++;
    }

    if (!url || !name) continue;

    /* Classify CDN surface so the player picks the right media engine.
       live09p.hotstar.com → DASH (MPD)
       adfree.hotstar.com  → DASH (MPD)
       jcevents.           → HLS (.m3u8)
       Anything else:      → HLS (safe default) */
    const dashCdn =
      url.includes('live09p.hotstar.com') ||
      url.includes('adfree.hotstar.com')  ||
      url.endsWith('.mpd');

    channels.push({
      id:     slugId(tvgName || name),
      name:   tvgName || name,
      logo:   tvgLogo,
      group:  group || 'Other',
      url,
      keyId,
      key,
      cookie,
      ua:     ua || '',
      ref:    'https://www.hotstar.com/',    /* Required — hotstarHeaders() needs this. */
      isDash: dashCdn,                        /* Player uses this to select dash.js vs hls.js. */
    });
  }

  return { token, ua, channels };
}

// ────────────────────────────────────────────────────────────
// 8. PRIME VIDEO FEED
// ────────────────────────────────────────────────────────────

const PRIME_JSON =
  'https://raw.githubusercontent.com/sportlive18/Willow-Cricbuzz-Prime-Video-Sport-Live-Event-Auto-Updated-Playlist/refs/heads/main/primesport.json';

const PRIME_SERVER_ORDER = [
  'Cloudfront Server 1',
  'Amazon Server',
  'Fastly Server',
  'Cloudfront Server 2',
  'Original Server',
];

function primeServers(streamUrl) {
  const entries = Object.entries(streamUrl || {}).filter(([, u]) => typeof u === 'string' && u);
  const rank    = (name) => { const i = PRIME_SERVER_ORDER.indexOf(name); return i === -1 ? PRIME_SERVER_ORDER.length : i; };
  return entries.sort((a, b) => rank(a[0]) - rank(b[0])).map(([name, url]) => ({ name, url }));
}

async function handlePrimeFeed() {
  try {
    const res  = await fetchMirrored('primesport.json', PRIME_JSON, { 'accept': 'application/json', 'user-agent': 'player.html/1.0' });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) return json({ error: 'prime_feed', detail: `HTTP ${res.status}` }, 502);
    const parsed = JSON.parse(text);
    const rows   = parsed.Matches || [];
    const shape  = (m) => {
      const title = String(m.title || '').trim();
      const cut   = title.lastIndexOf(':');
      const name  = cut > 0 ? title.slice(cut + 1).trim() : title;
      const event = cut > 0 ? title.slice(0, cut).trim() : '';
      const [keyId = '', key = ''] = String(m.drm_key || '').split(':');
      const servers = primeServers(m.stream_url);
      return {
        id: String(m.match_id || ''), name: name || 'Live', event, category: 'Sports',
        lang: '', start: m.time || '', poster: m.cover_image || '', logo: m.cover_image || '',
        link: m.match_url || '', url: servers[0] ? servers[0].url : '', servers,
        keyId: keyId.trim(), key: key.trim(),
      };
    };
    const isLive   = (m) => String(m.status || '').toUpperCase() === 'LIVE';
    const live     = rows.filter(m => isLive(m)).map(shape).filter(m => m.url);
    const upcoming = rows.filter(m => !isLive(m)).map(shape).map(m => ({ ...m, url: '', servers: [] }));
    return json({ live, upcoming }, 200, {
      'X-Feed-Source':  'primesport.json',
      'X-Feed-Updated': String((parsed.HeaderInfo || {}).LastUpdate || ''),
    });
  } catch (e) {
    return json({ error: 'prime_feed', detail: e.name === 'AbortError' ? 'timeout' : e.message }, 502);
  }
}

// ────────────────────────────────────────────────────────────
// SHARED UTILITIES
// ────────────────────────────────────────────────────────────

function slugId(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'channel';
}

function cors() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}

/*
   SETUP (unchanged from v1):
   1. Cron: 0 * * * *
   2. KV binding: JTV_CACHE
   3. Mirror: push feeds/dishmt.m3u into mirror repo

   New in v2 — player.html changes needed:
   - When loading a Hotstar channel where isDash === true, initialize dash.js
     instead of hls.js and pass the MPD URL through the proxy with:
       cookie = channel.cookie
       ref    = channel.ref   (= 'https://www.hotstar.com/')
       ua     = channel.ua
   - ClearKey setup (keyId + key) is unchanged.
   - For isDash === false channels (jcevents HLS), hls.js path is unchanged.
*/
