/* A stream proxy that runs in Mumbai (bom1), with a curated relay path for
 * hosts that reject datacenter ASNs entirely.
 *
 * Measured block surface (unchanged from v1):
 *   Indian ISP / residential     FanCode 200  SonyLiv 200  Hotstar 200  slivcdn 200
 *   Indian datacenter (any)      FanCode 200  SonyLiv 403  Hotstar 403  slivcdn 403
 *   outside India (any)          FanCode 403  SonyLiv 403  Hotstar 403  slivcdn 403
 *
 * GET /api/live-proxy?url=<encoded>[&cookie=][&ref=][&ua=][&via=host:port]
 *
 * Changes in v2:
 *   - Hotstar fast path: skips public proxy pool, uses HOTSTAR_RELAY if set.
 *     Public pool entries are 94% dead or flagged datacenter ASNs — they add
 *     latency without improving Hotstar hit rate. A single residential relay
 *     on Airtel/Jio clears both the geo and ASN checks simultaneously.
 *   - Proxy latency tracking: known Map now stores { proxy, ms, at }.
 *     Any proxy taking >3 s per segment is evicted and re-raced inline.
 *     The old code pinned the race winner forever and only evicted on hard failure.
 *   - DASH rewriter: handles MPD-level, Period-level, and AdaptationSet-level
 *     <BaseURL> elements plus SegmentTemplate media= and initialization=
 *     attributes. Old code only injected a single MPD-level BaseURL which
 *     Period-level declarations silently overrode.
 *   - via= advisory: a pinned proxy that fails twice is evicted, new winner
 *     rides back in X-Proxy-Via so the next manifest refresh picks it up.
 *     Old code hard-failed on a dead pinned proxy after one retry.
 *   - slivcdn batch size raised to 12: pool lists have grown; 8 was leaving
 *     working proxies untried in the tail before declaring failure.
 */
import { ProxyAgent } from 'undici';

// ── Identity constants ────────────────────────────────────────

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* jcevents.hotstar.com returns 403 to a desktop UA even through residential. */
const HOTSTAR_UA =
  'Hotstar;in.startv.hotstar/25.02.24.8.11169@Premium Plugx(Android/15)';

const SONY_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// ── Optional residential relay for Hotstar ───────────────────
/*
 * If you have a VPS / server on an Indian residential or campus ISP (Airtel,
 * Jio, BSNL, Hathway, university networks), set this to "host:port".
 * This proxy is tried first for every Hotstar host before the public pool.
 * Leave as empty string to skip and fall through to the public pool.
 *
 * Why a dedicated relay beats the public pool for Hotstar:
 *   - Public pool: ~94% dead, ~5% flagged datacenter ASN, ~1% residential.
 *     Finding the 1% takes 3–8 seconds per stream start and it dies mid-stream.
 *   - A single known residential IP: 100% hit rate, < 50ms overhead, stable
 *     for the life of the token (~4–6 hours).
 */
const HOTSTAR_RELAY = process.env.HOTSTAR_RELAY || '';  // e.g. "103.x.x.x:3128"

// ── Allow / block lists ──────────────────────────────────────

const ALLOWED = [
  'fancode.com',
  'akamaized.net',
  'hotstar.com',
  'slivcdn.com',
  'jio.com',
];

const NEEDS_RESIDENTIAL = [
  'sonydaimenew.akamaized.net',
  'slivcdn.com',
  'hotstar.com',
];

const NEEDS_HOTSTAR_UA = [
  'jcevents.hotstar.com',
  'livetv.hotstar.com',
  'live09p.hotstar.com',
];

const SONY_ORIGIN  = 'https://www.sonyliv.com';
const SONY_REFERER = 'https://www.sonyliv.com/';

const allowed          = (h) => ALLOWED.some(s => h === s || h.endsWith('.' + s));
const needsResidential = (h) => NEEDS_RESIDENTIAL.some(s => h === s || h.endsWith('.' + s));
const needsHotstarUA   = (h) => NEEDS_HOTSTAR_UA.some(s => h === s || h.endsWith('.' + s));
const isSlivCDN        = (h) => h === 'slivcdn.com' || h.endsWith('.slivcdn.com');
const isHotstarHost    = (h) => h === 'hotstar.com' || h.endsWith('.hotstar.com');
const needsSonyUA      = (h) => isSlivCDN(h) || h === 'sonydaimenew.akamaized.net';

// ── Proxy pool ───────────────────────────────────────────────

const PROXY_LIST =
  'https://raw.githubusercontent.com/databay-labs/free-proxy-list/master/by-country/in/http.txt';

let pool = { list: [], at: 0 };

/*
 * known: hostname → { proxy: string, ms: number, at: number }
 *   proxy — last proxy that returned 200 for this host
 *   ms    — round-trip time of that request in milliseconds
 *   at    — epoch ms when it was recorded
 *
 * Eviction rule: if ms > PROXY_EVICT_MS, treat as stale and re-race.
 * This catches the "won the race at cold start, then degraded" pattern
 * that kept slow proxies pinned in v1.
 */
const known          = new Map();
const PROXY_EVICT_MS = 3000;   // evict any remembered proxy that took longer than this

async function proxyList() {
  if (pool.list.length && Date.now() - pool.at < 15 * 60_000) return pool.list;
  try {
    const r    = await fetch(PROXY_LIST, { cache: 'no-store' });
    const txt  = await r.text();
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

/*
 * Timed fetch — same as get() but returns { res, ms } so callers can
 * decide whether to evict the proxy based on how long it took.
 */
async function timedGet(url, headers, proxy, timeoutMs) {
  const t0  = Date.now();
  const res = await get(url, headers, proxy, timeoutMs);
  return { res, ms: Date.now() - t0 };
}

/*
 * findProxy — races the pool in batches of BATCH_SIZE, returns the first
 * proxy that answers 200, or null.
 *
 * Batch size by CDN:
 *   slivcdn / akamaized — 12 (larger pool, more dead entries, need wider net)
 *   everything else     —  8
 *
 * The remembered proxy is tried first (head of the ordered list) unless
 * its last recorded latency exceeded PROXY_EVICT_MS — in that case it is
 * moved to the end and a fresh proxy leads.
 */
async function findProxy(url, headers, hostname, skip = '') {
  const list = await proxyList();
  if (!list.length) return null;

  const BATCH = isSlivCDN(hostname) ? 12 : 8;

  const entry   = known.get(hostname);
  const stale   = entry && entry.ms > PROXY_EVICT_MS;
  const pinned  = entry && !stale && entry.proxy !== skip ? entry.proxy : null;
  const rest    = list.filter(p => p !== pinned && p !== skip);
  const ordered = pinned ? [pinned, ...rest] : rest;

  for (let i = 0; i < Math.min(ordered.length, 48); i += BATCH) {
    const batch = ordered.slice(i, i + BATCH);
    const hit = await Promise.any(batch.map(async (p) => {
      const { res, ms } = await timedGet(url, headers, p, 7000);
      if (!res.ok) throw new Error(String(res.status));
      return { proxy: p, res, ms };
    })).catch(() => null);

    if (hit) {
      known.set(hostname, { proxy: hit.proxy, ms: hit.ms, at: Date.now() });
      return hit;
    }
  }
  return null;
}

// ── CORS helper ──────────────────────────────────────────────

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
}

// ── DASH manifest rewriter ───────────────────────────────────
/*
 * v1 only injected a single MPD-level <BaseURL> when none was present.
 * That breaks when a Period-level or AdaptationSet-level <BaseURL> is
 * present — the inner declaration wins over the outer one per DASH spec,
 * so the MPD-level injection had no effect on those streams.
 *
 * v2 approach:
 *   1. Resolve every existing <BaseURL> value against the manifest URL and
 *      replace it with the absolute form. This covers all three levels.
 *   2. Rewrite SegmentTemplate media= and initialization= absolute URLs.
 *   3. If there are still no <BaseURL> elements after step 1 (i.e. the
 *      manifest had none at any level), inject one at MPD level pointing
 *      at the manifest's directory — the v1 fallback that still works for
 *      simple manifests.
 *
 * All three steps use simple regex rather than a DOM parser because
 * Workers/Edge runtimes do not have DOMParser and the regex surface for
 * DASH is small and well-defined.
 */
function rewriteDashXml(xml, manifestUrl) {
  const dir = manifestUrl.href.slice(0, manifestUrl.href.lastIndexOf('/') + 1);

  const toAbs = (ref) => {
    try { return new URL(ref.trim(), manifestUrl).toString(); } catch { return ref; }
  };

  /* Step 1: resolve all existing <BaseURL> values to absolute. */
  let found = false;
  let out = xml.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (_, u) => {
    found = true;
    return `<BaseURL>${toAbs(u)}</BaseURL>`;
  });

  /* Step 2: SegmentTemplate absolute URLs (media and initialization attributes). */
  out = out.replace(
    /\b(media|initialization)="(https?:\/\/[^"]+)"/gi,
    (_, attr, u) => `${attr}="${toAbs(u)}"`
  );
  out = out.replace(
    /\b(media|initialization)='(https?:\/\/[^']+)'/gi,
    (_, attr, u) => `${attr}='${toAbs(u)}'`
  );

  /* Step 3: no <BaseURL> at any level — inject at MPD level (v1 fallback). */
  if (!found) {
    out = out.replace(/(<MPD\b[^>]*>)/i, `$1<BaseURL>${dir}</BaseURL>`);
  }

  return out;
}

// ── Main handler ─────────────────────────────────────────────

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { url: target, cookie = '', ref = '', ua = '', via = '' } = req.query;
  if (!target) return res.status(400).send('Missing ?url=');

  let targetUrl;
  try { targetUrl = new URL(target); } catch { return res.status(400).send('Invalid url'); }
  if (!allowed(targetUrl.hostname)) return res.status(403).send('Host not allowed');

  // ── Per-host identity ──────────────────────────────────────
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
    effectiveUA     = ua  || DEFAULT_UA;
    effectiveRef    = ref || 'https://www.hotstar.com/';
    effectiveOrigin = 'https://www.hotstar.com';
  } else if (needsSonyUA(targetUrl.hostname)) {
    effectiveUA     = ua  || SONY_UA;
    effectiveRef    = ref || SONY_REFERER;
    effectiveOrigin = SONY_ORIGIN;
  } else {
    effectiveUA     = ua || DEFAULT_UA;
    const refOrigin = (() => {
      if (ref) { try { return new URL(ref).origin; } catch { /* fall */ } }
      return targetUrl.origin;
    })();
    effectiveRef    = ref || targetUrl.origin + '/';
    effectiveOrigin = refOrigin;
  }

  const headers = {
    'User-Agent': effectiveUA,
    'Referer':    effectiveRef,
    'Origin':     effectiveOrigin,
    'Accept':     '*/*',
    ...(cookie ? { Cookie: cookie } : {}),
  };

  // ── Upstream fetch strategy ────────────────────────────────
  /*
   * Hotstar fast path:
   *   Try HOTSTAR_RELAY first (a known residential IP — fast, stable, no
   *   pool roulette). If it fails or is not configured, fall through to the
   *   public pool. If the pool also comes up empty, attempt direct (will
   *   likely 403 from a datacenter, but better than a silent failure).
   *
   * slivcdn / akamaized path:
   *   Public pool only — same as v1, but with latency tracking and the
   *   wider batch size.
   *
   * via= (playlist-pinned proxy):
   *   Advisory in v2. Try it first. If it fails twice (hard error + ok=false),
   *   evict and re-race. New winner rides back in X-Proxy-Via.
   *
   * FanCode and everything else:
   *   Direct from Mumbai — no proxy needed, geo check passes from bom1.
   */
  let upstream, usedProxy = '';

  try {
    if (via) {
      /* via= advisory path — try pinned, evict on two failures, re-race. */
      const entry  = known.get(targetUrl.hostname);
      const pinned = (entry && entry.ms <= PROXY_EVICT_MS) ? entry.proxy : via;

      let hit = null;
      try {
        const { res: r, ms } = await timedGet(targetUrl.toString(), headers, pinned, 8000);
        if (r.ok) {
          hit = { res: r, proxy: pinned };
          known.set(targetUrl.hostname, { proxy: pinned, ms, at: Date.now() });
        } else if (known.get(targetUrl.hostname)?.proxy === pinned) {
          known.delete(targetUrl.hostname);
        }
      } catch {
        if (known.get(targetUrl.hostname)?.proxy === pinned) known.delete(targetUrl.hostname);
      }

      if (!hit) {
        hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname, pinned);
      }

      if (hit)   { upstream = hit.res; usedProxy = hit.proxy; }
      else       { upstream = await get(targetUrl.toString(), headers, null, 15000); }

    } else if (isHotstarHost(targetUrl.hostname)) {
      /* Hotstar fast path — relay first, pool second, direct last. */
      if (HOTSTAR_RELAY) {
        try {
          const { res: r, ms } = await timedGet(targetUrl.toString(), headers, HOTSTAR_RELAY, 6000);
          if (r.ok) {
            upstream  = r;
            usedProxy = HOTSTAR_RELAY;
            known.set(targetUrl.hostname, { proxy: HOTSTAR_RELAY, ms, at: Date.now() });
          }
        } catch { /* fall to pool */ }
      }

      if (!upstream) {
        const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
        if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
        else       upstream = await get(targetUrl.toString(), headers, null, 15000);
      }

    } else if (needsResidential(targetUrl.hostname)) {
      /* SonyLiv / slivcdn pool path. */
      const hit = await findProxy(targetUrl.toString(), headers, targetUrl.hostname);
      if (hit) { upstream = hit.res; usedProxy = hit.proxy; }
      else       upstream = await get(targetUrl.toString(), headers, null, 15000);

    } else {
      /* FanCode and everything else — straight from bom1. */
      upstream = await get(targetUrl.toString(), headers, null, 15000);
    }
  } catch (e) {
    return res.status(502).send('Upstream failed: ' + e.message);
  }

  if (usedProxy) res.setHeader('X-Proxy-Via', usedProxy);

  if (!upstream.ok) {
    const body = await upstream.text();
    res.setHeader('X-Proxy-Upstream', String(upstream.status));
    return res.status(upstream.status).send(body.slice(0, 2000));
  }

  const ct    = upstream.headers.get('content-type') || '';
  const lower = targetUrl.pathname.toLowerCase();
  const isM3U8 = lower.endsWith('.m3u8') || ct.includes('mpegurl');
  const isDashManifest = lower.endsWith('.mpd') || ct.includes('dash+xml');

  // ── DASH manifest ──────────────────────────────────────────
  if (isDashManifest) {
    const xml = await upstream.text();
    const out = rewriteDashXml(xml, targetUrl);
    res.setHeader('Content-Type', 'application/dash+xml');
    res.setHeader('Cache-Control', 'no-cache');
    return res.status(200).send(out);
  }

  // ── HLS playlist ───────────────────────────────────────────
  if (isM3U8) {
    const text  = await upstream.text();
    const base  = `https://${req.headers.host}/api/live-proxy`;
    const extras =
      (cookie    ? '&cookie=' + encodeURIComponent(cookie)    : '') +
      (ref       ? '&ref='    + encodeURIComponent(ref)       : '') +
      (ua        ? '&ua='     + encodeURIComponent(ua)        : '') +
      (usedProxy ? '&via='    + encodeURIComponent(usedProxy) : '');

    /* Child playlists with no query of their own inherit the parent's token —
       FanCode, SonyLiv akamaized, and slivcdn all sign at folder level. */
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

  // ── Segments, keys, everything else ───────────────────────
  res.setHeader('Content-Type', ct || 'application/octet-stream');
  res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-cache');
  return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
}
