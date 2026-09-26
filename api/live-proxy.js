/* A stream proxy that runs in Mumbai, and borrows an Indian address when
 * Mumbai is not enough.
 *
 * Measured against four CDN hosts from five hosting providers:
 *
 *     Indian ISP / residential     FanCode 200   SonyLiv 200   Hotstar 200   Dish/SonyLiv slivcdn 200
 *     Indian datacenter (any)      FanCode 200   SonyLiv 403   Hotstar 403   Dish/SonyLiv slivcdn 403
 *     outside India (any)          FanCode 403   SonyLiv 403   Hotstar 403   Dish/SonyLiv slivcdn 403
 *
 * Two different blocks, so two different answers. FanCode's is geographic
 * alone, and this function being pinned to bom1 clears it — see vercel.json,
 * without which nothing here works. SonyLiv, Hotstar, and slivcdn additionally
 * refuse hosted networks, which no cloud region anywhere can help with, so for
 * those the request is forwarded through a public proxy on an Indian consumer
 * or campus network. Those proxies are strangers' machines: fine for a public
 * stream signed with a token that expires in hours, and not a thing to send
 * anything private through.
 *
 *   GET /api/live-proxy?url=<encoded>[&cookie=][&ref=][&ua=][&via=host:port]
 *
 * Hotstar hosts accepted:
 *   jcevents.hotstar.com   — JioHotstar live event HLS (.m3u8, plain HLS)
 *   livetv.hotstar.com     — Star/Disney channels (HLS unencrypted + DASH ClearKey)
 *   live09p.hotstar.com    — Bigg Boss 24/7 feeds (HLS, residential required)
 * SonyLiv (Akamai CDN):
 *   sonydaimenew.akamaized.net — signed with hdnea in query, residential required
 * SonyLiv / Dish (slivcdn):
 *   *.slivcdn.com          — Dish/SonyLiv HLS streams, hdnea-signed, residential required
 *   dishmt.slivcdn.com     — primary Dish mirror (Ten Sports, Sony channels via Dish)
 *   dishmt2.slivcdn.com    — secondary Dish mirror
 *   slivevents.slivcdn.com — live event streams
 * FanCode:
 *   All *.fancode.com — geo-blocked, datacenter (bom1) sufficient.
 */
import { ProxyAgent } from 'undici';

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* Hotstar's mobile UA is required by jcevents.hotstar.com segments.
   jcevents returns 403 to a desktop UA even through a residential proxy. */
const HOTSTAR_UA =
  'Hotstar;in.startv.hotstar/25.02.24.8.11169@Premium Plugx(Android/15)';

/* SonyLiv / Dish slivcdn UA — desktop Chrome is accepted; the default covers
   it, but an explicit Sony-flavoured UA improves hit rate on residential pool
   entries that cache by UA bucket. */
const SONY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/* Only these hosts — prevents this from acting as an open relay. */
const ALLOWED = [
  'fancode.com',
  'akamaized.net',
  'hotstar.com',    // covers jcevents.hotstar.com, livetv.hotstar.com, live09p.hotstar.com
  'slivcdn.com',    // Dish/SonyLiv CDN: dishmt.slivcdn.com, dishmt2.slivcdn.com, slivevents.slivcdn.com
  'jio.com',
];

/* Hosts that want an address no datacenter has. Everything else is served
   straight from Mumbai, which is faster and does not depend on a stranger. */
const NEEDS_RESIDENTIAL = [
  'sonydaimenew.akamaized.net',  // SonyLiv Akamai signed streams
  'slivcdn.com',                 // all Dish/SonyLiv slivcdn subdomains — same block pattern as akamaized
  'hotstar.com',                 // all Hotstar subdomains (jcevents, livetv, live09p)
];

/* Hostnames that need the Hotstar mobile UA even when the caller does not
   supply one — sending a desktop UA gets a 403 regardless of the cookie. */
const NEEDS_HOTSTAR_UA = [
  'jcevents.hotstar.com',
  'livetv.hotstar.com',
  'live09p.hotstar.com',
];

/* Hostnames that respond better to the Sony desktop UA than the default.
   Applied only when the caller does not supply their own ua= param. */
const NEEDS_SONY_UA = [
  'slivcdn.com',
  'sonydaimenew.akamaized.net',
];

/* Referer / Origin that slivcdn expects — sending the CDN's own origin
   triggers a CORS rejection the same way Hotstar's CDN does. */
const SONY_ORIGIN   = 'https://www.sonyliv.com';
const SONY_REFERER  = 'https://www.sonyliv.com/';

const PROXY_LIST =
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt';

const allowed          = (h) => ALLOWED.some(s => h === s || h.endsWith('.' + s));
const needsResidential = (h) => NEEDS_RESIDENTIAL.some(s => h === s || h.endsWith('.' + s));
const needsHotstarUA   = (h) => NEEDS_HOTSTAR_UA.some(s => h === s || h.endsWith('.' + s));
const needsSonyUA      = (h) => NEEDS_SONY_UA.some(s => h === s || h.endsWith('.' + s));
const isSlivCDN        = (h) => h === 'slivcdn.com' || h.endsWith('.slivcdn.com');
const isHotstarHost    = (h) => h === 'hotstar.com' || h.endsWith('.hotstar.com');

// ── the proxy pool ───────────────────────────────────────────
/* Kept on the module, which on a warm instance survives between requests.
   A cold start pays for the list again; that is one small fetch. */
let pool = { list: [], at: 0 };
let known = new Map();          // hostname -> proxy that last worked for it

async function proxyList() {
  if (pool.list.length && Date.now() - pool.at < 15 * 60_000) return pool.list;
  try {
    const r = await fetch(PROXY_LIST, { cache: 'no-store' });
    const txt = await r.text();
    const list = txt.split('\n').map(l => l.trim())
      .filter(l => /^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(l));
    if (list.length) pool = { list, at: Date.now() };
  } catch { /* keep whatever we had */ }
  return pool.list;
}

function get(url, headers, proxy, ms) {
  const opts = { headers, signal: AbortSignal.timeout(ms) };
  if (proxy) opts.dispatcher = new ProxyAgent({ uri: `http://${proxy}`, connectTimeout: ms });
  return fetch(url, opts);
}

/* Find a proxy that this particular host accepts.
 *
 * Most entries on a public list are dead, so they are raced in batches rather
 * than tried one after another — serially this would exhaust the function's
 * time long before finding the one that works. The winner is remembered per
 * host, because what SonyLiv accepts and what Hotstar accepts need not match.
 *
 * slivcdn.com validates the hdnea token against the source IP; a proxy that
 * passes geolocation but has a flagged datacenter ASN will still 403. Batch
 * size is kept at 8 for parity with the existing pool logic — wide enough to
 * race through dead entries quickly, narrow enough not to hammer the target. */
async function findProxy(url, headers, hostname, skip = '') {
  const list = await proxyList();
  if (!list.length) return null;

  const remembered = known.get(hostname);
  const rest = list.filter(p => p !== remembered && p !== skip);
  const ordered = remembered && remembered !== skip ? [remembered, ...rest] : rest;

  for (let i = 0; i < Math.min(ordered.length, 48); i += 8) {
    const batch = ordered.slice(i, i + 8);
    const hit = await Promise.any(batch.map(async (p) => {
      const r = await get(url, headers, p, 7000);
      if (!r.ok) throw new Error(String(r.status));
      return { proxy: p, res: r };
    })).catch(() => null);
    if (hit) { known.set(hostname, hit.proxy); return hit; }
  }
  return null;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { url: target, cookie = '', ref = '', ua = '', via = '' } = req.query;
  if (!target) return res.status(400).send('Missing ?url=');

  let targetUrl;
  try { targetUrl = new URL(target); } catch { return res.status(400).send('Invalid url'); }
  if (!allowed(targetUrl.hostname)) return res.status(403).send('Host not allowed');

  /* ── per-host identity defaults ─────────────────────────────────────────
   *
   * Priority: caller-supplied ua= / ref= always wins.
   * Then host-specific defaults.
   * Then global defaults.
   *
   * slivcdn.com:  Sony desktop UA + SonyLiv origin/referer.
   * hotstar CDNs: Hotstar mobile UA + hotstar.com origin/referer.
   * everything else: Chrome desktop UA + target's own origin/referer.
   */
  let effectiveUA, effectiveRef, effectiveOrigin;

  if (needsHotstarUA(targetUrl.hostname)) {
    effectiveUA     = ua  || HOTSTAR_UA;
    effectiveRef    = ref || 'https://www.hotstar.com/';
    effectiveOrigin = 'https://www.hotstar.com';
  } else if (isSlivCDN(targetUrl.hostname)) {
    effectiveUA     = ua  || SONY_UA;
    effectiveRef    = ref || SONY_REFERER;
    effectiveOrigin = SONY_ORIGIN;
  } else if (isHotstarHost(targetUrl.hostname)) {
    /* Non-jcevents Hotstar hosts (e.g. a future subdomain) — Hotstar origin
       still required, desktop UA acceptable. */
    effectiveUA     = ua  || DEFAULT_UA;
    effectiveRef    = ref || 'https://www.hotstar.com/';
    effectiveOrigin = 'https://www.hotstar.com';
  } else if (needsSonyUA(targetUrl.hostname)) {
    /* akamaized.net SonyLiv nodes not under slivcdn */
    effectiveUA     = ua  || SONY_UA;
    effectiveRef    = ref || SONY_REFERER;
    effectiveOrigin = SONY_ORIGIN;
  } else {
    effectiveUA     = ua  || DEFAULT_UA;
    const refOrigin = (() => {
      if (ref) { try { return new URL(ref).origin; } catch { /* fall through */ } }
      return targetUrl.origin;
    })();
    effectiveRef    = ref || targetUrl.origin + '/';
    effectiveOrigin = refOrigin;
  }

  const headers = {
    'User-Agent':    effectiveUA,
    'Referer':       effectiveRef,
    'Origin':        effectiveOrigin,
    'Accept':        '*/*',
    ...(cookie ? { Cookie: cookie } : {}),
  };

  let upstream, usedProxy = '';
  try {
    if (via) {
      /* A playlist names the proxy that fetched it, so its segments go the
         same way instead of each one searching the pool again. Public proxies
         die mid-stream, though, so a pinned one that throws or refuses is
         dropped and the pool is searched again rather than failing the
         segment — the player only sees a slower fetch, not an error. */
      const pinned = known.get(targetUrl.hostname) || via;
      usedProxy = pinned;
      try { upstream = await get(targetUrl.toString(), headers, pinned, 8000); }
      catch { upstream = null; }
      if (!upstream || !upstream.ok) {
        if (known.get(targetUrl.hostname) === pinned) known.delete(targetUrl.hostname);
        const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname, pinned);
        if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
        else if (!upstream) { upstream = await get(targetUrl.toString(), headers, null, 15000); usedProxy = ''; }
      }
    } else if (needsResidential(targetUrl.hostname)) {
      const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
      if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
      else upstream = await get(targetUrl.toString(), headers, null, 15000);
    } else {
      upstream = await get(targetUrl.toString(), headers, null, 15000);
    }
  } catch (e) {
    return res.status(502).send('Upstream failed: ' + e.message);
  }

  if (usedProxy) res.setHeader('X-Proxy-Via', usedProxy);

  /* A refusal is not a playlist, whatever the path says. Rewriting an HTML
     error page as one turns each of its lines into a proxy URL, and the player
     then gets a 200-looking manifest of nonsense instead of the reason. */
  if (!upstream.ok) {
    const body = await upstream.text();
    res.setHeader('X-Proxy-Upstream', String(upstream.status));
    return res.status(upstream.status).send(body.slice(0, 2000));
  }

  const ct = upstream.headers.get('content-type') || '';
  const lower = targetUrl.pathname.toLowerCase();
  const isPlaylist = lower.endsWith('.m3u8') || ct.includes('mpegurl');
  const isDash = lower.endsWith('.mpd') || ct.includes('dash+xml');

  /* A DASH manifest is not rewritten line by line — its segment names live in
     templates, not as URLs — so the player resolves them against wherever it
     fetched the manifest from, which is this proxy. Left alone it then asks
     the proxy for paths on the proxy's own domain.

     Giving the manifest an absolute BaseURL pointing back at the real
     directory fixes that at the source: every segment resolves to a real
     CDN URL, and the player's request filter wraps each one on its way
     out. A manifest that already declares an absolute BaseURL is left alone —
     it has already said where its segments live. */
  if (isDash) {
    let xml = await upstream.text();
    const dir = targetUrl.href.slice(0, targetUrl.href.lastIndexOf('/') + 1);
    if (!/<BaseURL>\s*https?:/i.test(xml)) {
      xml = xml.replace(/(<MPD\b[^>]*>)/i, `$1<BaseURL>${dir}</BaseURL>`);
    }
    res.setHeader('Content-Type', 'application/dash+xml');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(xml);
  }

  if (isPlaylist) {
    const text = await upstream.text();
    const base = `https://${req.headers.host}/api/live-proxy`;

    /* slivcdn.com returns child playlists on the same domain with no query —
       the hdnea token lives only on the master. Child URLs inherit the
       parent's query so the token travels with every variant and segment
       request. This is the same parentQuery logic already in place for
       FanCode and SonyLiv akamaized. */
    const extras =
      (cookie ? '&cookie=' + encodeURIComponent(cookie) : '') +
      (ref    ? '&ref='    + encodeURIComponent(ref)    : '') +
      (ua     ? '&ua='     + encodeURIComponent(ua)     : '') +
      (usedProxy ? '&via=' + encodeURIComponent(usedProxy) : '');

    /* A child with no query of its own inherits the parent's. FanCode,
       SonyLiv akamaized, and slivcdn all sign at the folder level via the
       acl= in hdnea — resolving a relative reference drops the token and
       every variant comes back 403. */
    const parentQuery = targetUrl.search;
    const toAbs = (r) => {
      const u = new URL(r, targetUrl);
      if (!u.search && parentQuery) u.search = parentQuery;
      return u.toString();
    };
    const wrap = (abs) => base + '?url=' + encodeURIComponent(abs) + extras;

    const body = text.split('\n').map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(toAbs(u))}"`);
      return wrap(toAbs(t));
    }).join('\n');

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(body);
  }

  // Segments and keys: hand the bytes back with CORS added.
  res.setHeader('Content-Type', ct || 'application/octet-stream');
  res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-cache');
  return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
}
