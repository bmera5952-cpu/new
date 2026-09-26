/**
 * Combined Cloudflare Worker for player.html
 *
 *   1. Channel feed   →  GET https://YOUR-WORKER.workers.dev/
 *                        (no ?url= param) — fetches + normalizes the JioTV feed.
 *
 *   2. HLS CORS proxy →  GET https://YOUR-WORKER.workers.dev/?url=<ENCODED_STREAM_URL>
 *                        Fetches the stream server-side, adds CORS, and rewrites
 *                        .m3u8 playlists so segments route back through the proxy.
 *                        This is what makes CORS-less CDNs (FanCode, slivcdn) play in hls.js.
 *
 * Point both NEW_JSON_URL and HLS_CORS_PROXY in player.html at this one worker.
 */

/* The feed, in preference order.
 *
 *   jtv.json is a scraper that republishes the whole JioTV line-up (~1,170
 *   channels) with a fresh Akamai token every run. It is the source of truth.
 *   jtv-plus is what this worker used to read; it survives only as a fallback
 *   for the minutes when raw.githubusercontent is unreachable, and it carries
 *   a tenth of the channels.
 *
 * Both are read live on every request — no edge cache, see fetchFresh — so a
 * page refresh in the player always gets the newest tokens. That matters:
 * the tokens these feeds carry expire in hours, and a cached copy is a copy
 * of dead links. */
const JTV_JSON = 'https://raw.githubusercontent.com/sportlive18/jio-tv-auto-update-playlist/refs/heads/main/jtv.json';
const JTV_PLUS = 'https://jtv-plus.jijenoh451.workers.dev/stream/data.json';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors() });
    }

    const reqUrl = new URL(request.url);

    // Route: ?url= → HLS proxy, ?feed=X → named feed, otherwise JioTV channel feed.
    if (reqUrl.searchParams.has('url')) {
      return handleProxy(reqUrl);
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

  /* Hourly cron (see SETUP at the foot of this file).
     This does not serve anything — requests always go to the live feed — it
     just keeps the KV snapshot warm so the fallback is an hour old at worst
     rather than however long ago someone last loaded the page. */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshSnapshot(env));
  },
};

// ────────────────────────────────────────────────────────────
// SHARED FETCH HELPERS
// ────────────────────────────────────────────────────────────

/* Neither Cloudflare's edge cache nor GitHub's CDN may answer this: a cached
   channel list is a list of expired tokens. `cache: no-store` turns off the
   edge cache, and the cache-buster defeats raw.githubusercontent's own. */
function fetchFresh(url, headers) {
  const bust = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
  return fetch(bust, { headers, cache: 'no-store' });
}

/* Per-source timeout wrapper — Cloudflare workers have a 30-second CPU limit.
   A single stalled fetch to raw.githubusercontent eats the whole budget.
   Cap every source at 5 s so four sources in series still finish with room. */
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

/* Our own mirror of each feed, refreshed on a schedule.
   Upstream first, mirror second — and the order is the whole point.
   These playlists carry tokens that expire in hours. A mirror half an hour
   old hands back a dead token while the source has a live one. Asked in
   this order it cannot. Freshness always comes from the source. */
const MIRROR = 'https://raw.githubusercontent.com/sanju-github24/m3u8-player/refs/heads/main/feeds/';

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
    } catch { /* try the next */ }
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
  ['jtv.json', JTV_JSON,   { 'accept': 'application/json', 'user-agent': 'player.html/1.0' }],
  ['mirror',   MIRROR + 'jtv.json', { 'accept': 'application/json', 'user-agent': 'player.html/1.0' }],
  ['jtv-plus', JTV_PLUS,   BROWSERISH],
];

/* One source, fetched and normalized. Throws rather than returning junk. */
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

  /* Both upstreams are down. Stale snapshot beats a 502. */
  const snap = await readSnapshot(env);
  if (snap) {
    return json(snap.channels, 200, {
      'X-Feed-Source':          'snapshot',
      'X-Snapshot-Age-Seconds': String(Math.round((Date.now() - snap.at) / 1000)),
    });
  }

  return json({ error: 'no_feed', tried: errors }, 502);
}

// ── Warm fallback, kept in KV ────────────────────────────────
const SNAPSHOT_KEY = 'feed-snapshot';

function saveSnapshot(env, channels) {
  if (!env || !env.JTV_CACHE) return;
  env.JTV_CACHE.put(SNAPSHOT_KEY, JSON.stringify({ at: Date.now(), channels }))
    .catch(() => {});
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
    } catch { /* try the next source */ }
  }
}

/* Normalize both feed shapes into the one shape player.html reads.
 *
 * Where the row has a `cookie`, the URL is stripped back to its path.
 * Where there is no cookie, the token in the query string is promoted into
 * the cookie field and taken off the URL. In the cookie field the player's
 * request filter puts it on every request, segments included. */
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

/* Unix seconds an __hdnea__ / hdnea token stops being accepted. */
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
// 2. HLS CORS PROXY
// ────────────────────────────────────────────────────────────

async function handleProxy(reqUrl) {
  const target = reqUrl.searchParams.get('url');

  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    return new Response('Invalid url', { status: 400, headers: cors() });
  }

  /* Optional caller-supplied headers, for CDNs that want more than CORS.
     Hotstar's live09p and slivcdn both check Cookie, Referer, and Origin
     together — missing any one of the three answers 403. A browser cannot
     set Cookie on a cross-origin request (forbidden header name), which is
     the whole reason those streams need a proxy rather than just a CORS shim. */
  const cookie = reqUrl.searchParams.get('cookie') || '';
  const ref    = reqUrl.searchParams.get('ref')    || '';
  const ua     = reqUrl.searchParams.get('ua')     || '';

  let refOrigin = targetUrl.origin;
  if (ref) { try { refOrigin = new URL(ref).origin; } catch { /* keep target's */ } }

  const upstream = await fetch(targetUrl.toString(), {
    headers: {
      'User-Agent': ua ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
      'Referer': ref || targetUrl.origin + '/',
      'Origin':  refOrigin,
      'Accept':  '*/*',
      ...(cookie ? { 'Cookie': cookie } : {}),
    },
  });

  const contentType = upstream.headers.get('content-type') || '';
  const path        = targetUrl.pathname.toLowerCase();
  const isPlaylist  =
    path.endsWith('.m3u8') ||
    contentType.includes('mpegurl') ||
    contentType.includes('vnd.apple.mpegurl');

  const proxyBase = reqUrl.origin + reqUrl.pathname;

  /* A refusal is not a playlist, whatever the path says. Hand the failure
     back as-is so the player sees the actual status rather than a mangled
     manifest full of proxy URLs. */
  if (!upstream.ok) {
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: { ...cors(), 'Content-Type': 'text/plain', 'X-Proxy-Upstream': String(upstream.status) },
    });
  }

  if (isPlaylist) {
    const text = await upstream.text();
    /* The same headers have to ride along on every segment, not just the
       playlist — the CDN checks each request, and a signed playlist whose
       segments arrive bare is exactly how a stream loads and then stalls.
       This is the root cause of "plays for two seconds then 403s" on both
       slivcdn and Akamai. */
    const extras =
      (cookie ? '&cookie=' + encodeURIComponent(cookie) : '') +
      (ref    ? '&ref='    + encodeURIComponent(ref)    : '') +
      (ua     ? '&ua='     + encodeURIComponent(ua)     : '');
    const rewritten = rewritePlaylist(text, targetUrl, proxyBase, extras);
    return new Response(rewritten, {
      status: upstream.status,
      headers: {
        ...cors(),
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-cache',
      },
    });
  }

  // Segments / keys / anything else: stream bytes straight through with CORS added.
  const headers = new Headers(upstream.headers);
  for (const [k, v] of Object.entries(cors())) headers.set(k, v);
  headers.delete('content-security-policy');
  return new Response(upstream.body, { status: upstream.status, headers });
}

function rewritePlaylist(text, baseUrl, proxyBase, extras = '') {
  const wrap = (absUrl) => proxyBase + '?url=' + encodeURIComponent(absUrl) + extras;

  /* A child URL with no query of its own inherits the parent's.
     SonyLiv signs with ?hdnea= in the query and an acl of /*, so every
     variant and segment needs the token too — but a playlist names them
     relatively, and resolving a relative reference throws the query away. */
  const parentQuery = baseUrl.search;
  const toAbs = (ref) => {
    const u = new URL(ref, baseUrl);
    if (!u.search && parentQuery) u.search = parentQuery;
    return u.toString();
  };

  return text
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
}

function cors() {
  return {
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}

// ────────────────────────────────────────────────────────────
// 3. SONYLIV LIVE-EVENT FEED  (hardened — multi-source, token expiry)
// ────────────────────────────────────────────────────────────
/*
 * CDN surface: sonydaimenew.akamaized.net
 * Token type:  short-lived __hdnea__ (~4–6 h), refreshed by the srhady repo.
 *
 * Failure modes that were present before this version:
 *   - Single source: one GitHub repo outage = total feed failure.
 *   - No token expiry check: dead tokens handed to the player → silent 403 loop.
 *   - No per-source timeout: one stalled GitHub fetch consumed the worker budget.
 *   - Token left in query string: Akamai checked each segment bare → played 2s then died.
 *
 * All four are fixed here. See also parseSonyM3U() which handles both CDN surfaces.
 */
const SONY_SOURCES = [
  'https://raw.githubusercontent.com/srhady/SonyLiv/refs/heads/main/sonyliv_playlist.m3u',
  MIRROR + 'sonyliv.m3u',
];

async function handleSonyFeed() {
  const errors = [];

  for (const srcUrl of SONY_SOURCES) {
    try {
      const res  = await fetchFreshTimeout(srcUrl, {
        'accept':     '*/*',
        'user-agent': 'player.html/1.0',
      });
      const text = await res.text();

      if (!res.ok || !text.trim().startsWith('#EXTM3U')) {
        errors.push(`${srcUrl}: HTTP ${res.status}`);
        continue;
      }

      const live = parseSonyM3U(text, 'sony');
      if (!live.length) { errors.push(`${srcUrl}: parsed 0 channels`); continue; }

      /* Surface the earliest token expiry so the player can warn the viewer
         before the feed goes dark. The minimum across all channels is the
         right signal: the first to expire kills the feed. */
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
// 4. DISHMT SLIVCDN LINEAR-CHANNEL FEED  (new)
// ────────────────────────────────────────────────────────────
/*
 * CDN surface: dishmt.slivcdn.com
 * Token type:  long-lived hdnea, shared across all channels via acl=/*
 *              One token covers every channel on this CDN — when it expires,
 *              all 21 channels 403 simultaneously. X-Token-Expiry in the
 *              response lets the player warn the viewer before it happens.
 *
 * Channel type: always-on linear TV (SET, SAB, Sony Ten 1-5, Sony MAX …)
 *               Not time-bounded events, so the response shape is
 *               { channels: [...] } matching the JioTV feed, not { live, upcoming }.
 *
 * Source list: add more URLs here as new mirrors of the dishmt M3U are found.
 *              The handler tries them in order and returns the first that parses
 *              cleanly with at least one channel.
 *
 * Mirror setup: drop the M3U into your mirror repo at feeds/dishmt.m3u
 *               (same convention as fancode.json / willow.json). The existing
 *               CI workflow picks it up automatically.
 */
const DISHMT_SOURCES = [
  MIRROR + 'dishmt.m3u',
  // Add additional public mirrors of the dishmt playlist here as they become
  // available. The primary mirror above is tried first; these are fallbacks.
  // Example: 'https://raw.githubusercontent.com/other-user/repo/main/dishmt.m3u',
];

async function handleDishmtFeed() {
  const errors = [];

  for (const srcUrl of DISHMT_SOURCES) {
    try {
      const res  = await fetchFreshTimeout(srcUrl, {
        'accept':     '*/*',
        'user-agent': 'player.html/1.0',
      });
      const text = await res.text();

      if (!res.ok || !text.trim().startsWith('#EXTM3U')) {
        errors.push(`${srcUrl}: HTTP ${res.status}`);
        continue;
      }

      const parsed = parseSonyM3U(text, 'dishmt');
      if (!parsed.length) { errors.push(`${srcUrl}: parsed 0 channels`); continue; }

      /* One token covers the whole CDN surface — any channel's expiry == feed's expiry. */
      const expiry = parsed.find(c => c.expire_time)?.expire_time || '';

      /* Normalize into the JioTV channel shape so the player needs no separate
         code path. The fields it reads (channel_id, channel_name, channel_logo,
         channel_url, cookie, expire_time) are identical. */
      const channels = parsed.map(c => ({
        channel_id:    c.id,
        channel_name:  c.name,
        channel_logo:  c.logo,
        channel_url:   c.url,
        channel_group: c.category,
        cookie:        c.cookie,
        expire_time:   c.expire_time,
        cdn:           'dishmt',
        keyId:         '',
        key:           '',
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
/*
 * Handles both CDN surfaces (sonydaimenew.akamaized.net and dishmt.slivcdn.com)
 * because both publish the same #EXTM3U format with hdnea tokens.
 *
 * Token handling — why the cookie split matters:
 *   The raw playlist carries the hdnea token in the URL query string.
 *   Leaving it there signs only the manifest request. Both Akamai and slivcdn
 *   check every segment individually — a signed manifest with unsigned segments
 *   loads the playlist and then 403s every .ts chunk. Result: stream plays for
 *   ~2 seconds (the first buffered segment) then dies.
 *
 *   Splitting the token into the cookie field lets the CORS proxy append it to
 *   every request — manifest and segments both. That's the fix for "plays then
 *   stops." The bare URL path is what the proxy fetches; the cookie is what it
 *   forwards on every downstream request.
 *
 * cdnHint parameter:
 *   'sony'   → sonydaimenew / live events  → category defaults to event group
 *   'dishmt' → dishmt.slivcdn.com          → category defaults to channel group
 */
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

    /* Advance past KODIPROP / EXTVLCOPT directives to find the URL line. */
    let rawUrl = '';
    for (let j = i + 1; j < lines.length; j++) {
      const n = lines[j].trim();
      if (!n) continue;
      if (n.startsWith('#')) continue;
      rawUrl = n;
      i = j;
      break;
    }
    if (!rawUrl || !name) continue;

    /* Split hdnea token out of the URL into the cookie field.
       VLC pipe params ("?|cookie=…") are stripped entirely — the player
       handles those fields separately via the proxy. */
    const pipeIdx = rawUrl.indexOf('?|');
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
      id:          tvgId || slugId(name),
      name,
      event:       group || '',
      category:    group || (cdnHint === 'dishmt' ? 'Channels' : 'Sports'),
      channel:     cdnHint === 'dishmt' ? 'SonyLIV' : 'SonyLiv',
      lang:        '',
      poster:      logo || '',
      logo:        logo || '',
      start:       '',
      url:         bareUrl,
      cookie,
      expire_time: expiry,
      cdn:         cdnHint,
    });
  }

  return out;
}

// ────────────────────────────────────────────────────────────
// 5. FANCODE FIXTURES
// ────────────────────────────────────────────────────────────
/*
 * Two publishers, two shapes, one normalizer.
 *   sportlive18 — dai_url / adfree_url, team names, thumbnail
 *   zyphx8      — auto_streams[0].auto, quality-to-URL map
 */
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

      const live = matches
        .filter(m => String(m.status || '').toUpperCase() === 'LIVE')
        .map(normalizeFancode)
        .filter(m => m && m.url);

      const upcoming = matches
        .filter(m => {
          const st = String(m.status || '').toUpperCase();
          return st && st !== 'LIVE' && st !== 'COMPLETED' && st !== 'ENDED';
        })
        .map(normalizeFancode)
        .filter(Boolean)
        .map(m => ({ ...m, url: '' }));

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
    poster:   art,
    logo:     art,
    ua:       m['user-agent'] || '',
    url,
  };
}

function cleanName(n) {
  return String(n || '').replace(/\s*\[[^\]]*\]\s*$/, '').replace(/\s+/g, ' ').trim();
}

// ────────────────────────────────────────────────────────────
// 6. WILLOW CRICKET SCHEDULE
// ────────────────────────────────────────────────────────────
/*
 * Schedule only — no stream URLs. Carries what is coming up, when, and the
 * artwork for it. Each fixture links to its Amazon page for playback.
 */
const WILLOW_JSON =
  'https://raw.githubusercontent.com/sportlive18/Willow-Cricbuzz-Prime-Video-Sport-Live-Event-Auto-Updated-Playlist/refs/heads/main/willow.json';

async function handleWillowFeed() {
  try {
    const res  = await fetchMirrored('willow.json', WILLOW_JSON, { 'accept': 'application/json', 'user-agent': 'player.html/1.0' });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) {
      return json({ error: 'willow_feed', detail: `HTTP ${res.status}` }, 502);
    }

    const parsed = JSON.parse(text);
    const rows   = parsed.Matches || [];

    const shape = (m) => {
      const bits  = String(m.title || '').split(' - ');
      const name  = bits.length > 1 ? bits[bits.length - 1].trim() : (m.title || '');
      const event = bits.length > 1 ? bits.slice(0, -1).join(' · ').trim() : '';
      return {
        id:       String(m.match_id || ''),
        name:     name || 'Cricket',
        event,
        category: 'Cricket',
        lang:     '',
        start:    m.time || '',
        poster:   m.cover_image || '',
        logo:     m.cover_image || '',
        link:     m.match_url || '',
        url:      '',
      };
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
// 7. HOTSTAR CHANNELS
// ────────────────────────────────────────────────────────────
/*
 * Hotstar/JioHotstar channel line-up from premiumplugx.com.
 * Regenerated daily with a fresh hdntl token — no manual token-pasting.
 *
 * Plain HLS channels (jcevents) need only the cookie.
 * DASH channels (livetv, live09p) also carry keyId + key for ClearKey decryption.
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
    });
  }

  return { token, ua, channels };
}

// ────────────────────────────────────────────────────────────
// 8. PRIME VIDEO FREE SPORTS
// ────────────────────────────────────────────────────────────
/*
 * Amazon's free live sport. Every stream is DASH under ClearKey.
 * drm_key arrives as "keyId:key" — split here, not in five player places.
 *
 * Server order matters: only dash-ott.bia-cf.live.pv-cdn.net accepts a
 * foreign Origin, so it goes first as the one URL a browser can fetch
 * unaided. The rest require the CORS proxy.
 */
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
  const rank    = (name) => {
    const i = PRIME_SERVER_ORDER.indexOf(name);
    return i === -1 ? PRIME_SERVER_ORDER.length : i;
  };
  return entries
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([name, url]) => ({ name, url }));
}

async function handlePrimeFeed() {
  try {
    const res  = await fetchMirrored('primesport.json', PRIME_JSON, { 'accept': 'application/json', 'user-agent': 'player.html/1.0' });
    const text = await res.text();
    if (!res.ok || text.trim().startsWith('<')) {
      return json({ error: 'prime_feed', detail: `HTTP ${res.status}` }, 502);
    }

    const parsed = JSON.parse(text);
    const rows   = parsed.Matches || [];

    const shape = (m) => {
      const title = String(m.title || '').trim();
      const cut   = title.lastIndexOf(':');
      const name  = cut > 0 ? title.slice(cut + 1).trim() : title;
      const event = cut > 0 ? title.slice(0, cut).trim() : '';

      const [keyId = '', key = ''] = String(m.drm_key || '').split(':');
      const servers = primeServers(m.stream_url);

      return {
        id:       String(m.match_id || ''),
        name:     name || 'Live',
        event,
        category: 'Sports',
        lang:     '',
        start:    m.time || '',
        poster:   m.cover_image || '',
        logo:     m.cover_image || '',
        link:     m.match_url || '',
        url:      servers[0] ? servers[0].url : '',
        servers,
        keyId:    keyId.trim(),
        key:      key.trim(),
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

/* A stable slug-id from a channel name. Survives list rebuilds where
   the playlist has no ids of its own and ordering is not fixed. */
function slugId(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'channel';
}

/* ────────────────────────────────────────────────────────────
   SETUP

   Requests always go live — the player gets the newest tokens on every load.
   The hourly job keeps a fallback warm for raw.githubusercontent outages.
   Stale data is the last resort here, never the default.

   1. Cron trigger:  Worker → Settings → Triggers → Cron Triggers → Add
                     0 * * * *   (top of every hour)

   2. KV namespace:  Storage & Databases → KV → Create (any name)
                     Worker → Settings → Bindings → Add → KV namespace
                     Variable name:  JTV_CACHE   ← must match exactly

   3. Mirror feeds:  Push feeds/dishmt.m3u into your mirror repo.
                     The CI workflow that mirrors fancode.json / willow.json
                     picks it up automatically.

   Check which path answered with the response headers:
     X-Feed-Source: jtv.json | jtv-plus | snapshot | sonyliv.m3u | dishmt.slivcdn.com | …
     X-Token-Expiry: <unix seconds>   (sony and dishmt feeds)
     X-Snapshot-Age-Seconds: <n>      (only when serving the JioTV fallback)
   ──────────────────────────────────────────────────────────── */
