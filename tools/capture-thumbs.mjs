// Keeps a deployment's shared thumbnail store (/api/thumb) warm.
//
// Run by .github/workflows/thumbs-cron.yml on two cues, and it behaves
// differently for each (env FILL_ONLY):
//   • ON DEPLOY (push, FILL_ONLY=1) — FILL mode: warm only the GAPS. A world
//     that already has a crop is left exactly as it is, so a redeploy preserves
//     every curated thumbnail and spends no quota on links already covered; only
//     brand-new/expired links get captured. (Crops are keyed by URL not slot, so
//     a reorg that just moves/duplicates a link reuses its crop for free.)
//   • DAILY (schedule) / manual (FILL_ONLY unset) — FULL refresh + touch-up:
//     re-shoot both slots, re-touching the stored bytes when a capture is down —
//     but only up to MAX_RETOUCH_MS, so a persistently-failing provider can no
//     longer keep a weeks-old crop alive forever (see the constant).
//
// For each world it fills BOTH of the store's slots — the ACTIVE crop and the
// PARKED (alt) one (fill mode skips a world outright once its ACTIVE slot exists):
//   1. GETs /api/thumb?url= for the current crop, an upload token, and
//      x-thumb-prov-want — the world's PINNED provider (an owner.config
//      thumbLock, else the store's own thum.io hold, else microlink);
//   2. captures that pinned provider and PUTs it as the ACTIVE crop — or, if
//      the capture fails, re-PUTs the existing bytes so a good crop never
//      silently expires on a low-traffic day;
//   3. captures the OTHER provider and PUTs it with ?alt=1, so the /thumbs
//      Swap option stays fresh instead of quietly expiring on its own 24h TTL —
//      or, if THAT capture also fails, GETs the parked crop's bytes (?alt=1) and
//      re-PUTs them, the same re-touch the active slot gets, so neither slot ever
//      silently expires and the store is never left thumbnail-lacking.
//
// Doing both costs no extra microlink quota. Exactly one of {pinned, other} is
// microlink, so it is still ONE microlink capture per world from the runner's
// IP (which has real quota, unlike Cloudflare's shared one); the thum.io side
// rides the site's own /api/shot proxy, which is keyless and quota-free.
//
// Why it must read the pin rather than always shooting microlink (what it used
// to do): the store lets only the pinned provider hold the active slot. On a
// pinned thum.io world a microlink PUT just parks as the spare — so the crop
// this job exists to maintain was the one crop it could never touch, and it sat
// there expiring until some visitor happened to re-capture it. Reading the pin
// also means a world pinned AFTER its crop was taken converges on the next run.
//
// Best-effort throughout, but not silently: a capture is retried (providers
// answer a cold URL with a placeholder while they render — see capture()), a
// failed capture falls back to the re-touch, and a world that ends with an
// EMPTY active slot is named in an ::warning:: and turns the full nightly run
// red, because that world's next visitor is the one who pays for the capture.
// Needs one env var, SITE_URL (e.g. https://akilluminati47.pages.dev); no
// secrets — the upload token is issued by the site itself.
//
// Node 18+ (global fetch). Usage: SITE_URL=https://… node tools/capture-thumbs.mjs

const SITE = (process.env.SITE_URL || '').replace(/\/+$/, '');
if (!SITE){ console.log('SITE_URL not set — nothing to do.'); process.exit(0); }

// FILL_ONLY=1 is the DEPLOY warm (the workflow's push trigger): warm only the
// GAPS and never re-shoot a crop that already exists, so a redeploy preserves
// every curated thumbnail exactly and spends no provider quota on links that are
// already covered. Unset = the daily cron's FULL refresh/touch-up cycle. See
// warmOne + the header note.
const FILL_ONLY = process.env.FILL_ONLY === '1';

const SHOT_W = 1600, SHOT_H = 900;

// How long a crop may be kept alive by RE-TOUCHING alone (see warmOne). The
// re-touch exists so one bad capture day can't blank a slab — but it reset the
// 24h TTL with no ceiling, so a world whose provider was persistently down (a
// 403 on that domain, a burst 429) had its crop held alive forever: the store
// never missed, so no visitor ever re-captured either, and "KV's TTL IS the
// refresh cycle" quietly stopped being true. Past this age we stop propping the
// crop up and let it expire — the slab goes to whatever the next real capture
// yields, which is the behaviour a store miss was always supposed to trigger.
const MAX_RETOUCH_MS = 3 * 864e5;   // 3 days
const tooOldToKeep = ts => {
  const t = parseInt(ts || '', 10);
  return Number.isFinite(t) && t > 0 && Date.now() - t > MAX_RETOUCH_MS;
};
const withProto = u => /^https?:\/\//i.test(u) ? u : 'https://' + u;
const enc = encodeURIComponent;
const dayKey = () => Math.floor(Date.now() / 864e5);   // rotates with the store's 24h TTL
// Daily-rotating target key (matches the /api/thumb 24h TTL): EVERY provider
// caches its render per exact URL, so a bare URL lets a since-fixed page sit in
// the provider's cache and get re-uploaded here as "fresh" every night. One key
// per day caps that at 24h and costs no extra quota (the site ignores the
// unknown param). Same param name and same bucket as /api/shot's keyedTarget,
// so this run and every visitor share one render per world per day.
const dayTarget = url => {
  const full = withProto(url);
  return `${full}${full.includes('?') ? '&' : '?'}fgshot=d${dayKey()}`;
};
const microlinkURL = url =>
  `https://api.microlink.io/?url=${enc(dayTarget(url))}&screenshot=true&embed=screenshot.url`
    + `&viewport.width=${SHOT_W}&viewport.height=${SHOT_H}&viewport.deviceScaleFactor=1`
    + `&waitUntil=networkidle0&waitForTimeout=2500&meta=false`;
// thum.io renders only through the site's own proxy (its hotlink guard 403s a
// direct cross-origin fetch), which is exactly what makes this side free. The
// prov pin gets its own edge-cache family there, and fresh= rotates daily so
// the proxy can never hand back a render older than the cycle being refreshed —
// it is the day bucket, not a nonce, so the proxy keys thum.io's target to the
// SAME url a visitor would and the world renders once a day, not twice.
const thumioURL = url =>
  `${SITE}/api/shot?url=${enc(withProto(url))}&w=${SHOT_W}&h=${SHOT_H}&prov=thumio&fresh=d${dayKey()}`;

// A capture is retried, because BOTH providers render asynchronously: the first
// ask for a target URL the provider has never seen kicks the render off and
// frequently answers straight away with a queue placeholder, a 5xx or a tiny
// error PNG instead of waiting for it. Every night's run asks about a
// brand-new URL (dayTarget rotates the fgshot= key), so EVERY world is a cold
// ask and that first answer was the only one this job ever looked at: one try,
// then `skip` — the active slot left empty for the rest of the day, until a
// visitor's own browser captured it on arrival. A run full of skip/alt still
// exited green, which is why the store could be cold with nothing looking
// broken. By the second or third attempt the render the FIRST attempt started
// is sitting in the provider's cache and comes back in under a second, so this
// costs real time only on the worlds that would otherwise have been blank.
const RETRY_WAITS_MS = [0, 12_000, 25_000];
const CAPTURE_TIMEOUT_MS = 75_000;     // a hung provider can't stall the whole run
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function capture(url, prov){
  let why = 'no attempt';
  for (const wait of RETRY_WAITS_MS){
    if (wait) await sleep(wait);
    try {
      const r = await fetch(prov === 'thumio' ? thumioURL(url) : microlinkURL(url),
                            { signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS) });
      const type = r.headers.get('content-type') || '';
      if (!r.ok){ why = `HTTP ${r.status}`; continue; }
      if (!type.startsWith('image/')){ why = `content-type ${type || 'none'}`; continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length <= 1500){ why = `${buf.length}B (placeholder)`; continue; }
      return { buf, type };
    } catch (e){ why = e?.name === 'TimeoutError' ? 'timed out' : (e?.message || 'fetch failed'); }
  }
  // logged, not swallowed: the next time the hall is cold this line says which
  // provider gave up on which world, and why
  console.log(`      ${prov} capture failed after ${RETRY_WAITS_MS.length} tries — ${why}`);
  return null;
}

// The parked (alt / Swap) crop's own bytes + its true provider + original capture
// timestamp, so a down-capture day can re-touch the spare instead of letting it
// expire. null = nothing parked.
async function getAlt(url){
  try {
    const r = await fetch(`${SITE}/api/thumb?url=${enc(url)}&alt=1`, { cache:'no-store' });
    if (!r.ok) return null;
    const type = r.headers.get('content-type') || 'image/png';
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 1500
      ? { buf, type, prov: r.headers.get('x-thumb-prov') || 'microlink', ts: r.headers.get('x-thumb-ts'), ver: r.headers.get('x-thumb-ver') }
      : null;
  } catch { return null; }
}

// alt=1 parks the crop in the spare slot; without it the store applies its own
// rule — the pinned provider takes the active slot, anything else parks anyway.
// `ts` preserves the original capture timestamp on a re-touch (TTL reset) so the
// "newest fetched" image stays accurately identifiable.
async function put(url, token, prov, img, alt, ts, ver){
  try {
    const tsParam = ts ? `&ts=${enc(ts)}` : '';
    const verParam = ver ? `&ver=${enc(ver)}` : '';
    const r = await fetch(`${SITE}/api/thumb?url=${enc(url)}&t=${enc(token)}&prov=${prov}${alt ? '&alt=1' : ''}${tsParam}${verParam}`,
                          { method:'PUT', body: img.buf, headers:{ 'content-type': img.type } });
    return r.ok;
  } catch { return false; }
}

// The site's own RESOLVED owner config, read from the same two routes the site
// itself uses, in the same order. /api/owner-config answers only from the
// OWNER_CONFIG secret; /owner.config.json is the Function that falls back to a
// COMMITTED owner.config.json — and an owner who retired the secret (as this
// one did) is served entirely by the second. Asking only the first is how this
// job spent months warming the TEMPLATE's ten default worlds (the config.js
// scrape below) while the owner's real sixteen were never refreshed at all —
// they stayed on whatever a passing visitor happened to capture. A template or
// fork has neither route → both 404 → the scrape still covers it.
let _cfg;
async function ownerConfig(){
  if (_cfg !== undefined) return _cfg;
  for (const route of ['/api/owner-config', '/owner.config.json']){
    try {
      const r = await fetch(`${SITE}${route}`, { cache:'no-store' });
      if (!r.ok) continue;
      const cfg = await r.json();
      if (cfg && typeof cfg === 'object') return (_cfg = cfg);
    } catch {}
  }
  return (_cfg = null);
}

// World list: prefer the site's own resolved owner config, else scrape config.js.
async function worlds(){
  const urls = new Set();
  const cfg = await ownerConfig();
  if (cfg){
    for (const p of cfg.projects || []) if (p.url) urls.add(p.url.trim());
    // LIVE walls included: a live slab still needs a crop — it is the portrait
    // the mirrors bounce, and on touch the wall demotes to an ordinary captured
    // world. Skipping them left the two most prominent slabs in the hall living
    // on visitor captures alone.
    for (const s of ['west','east']){ const w = cfg.walls?.[s]; if (w?.on && w.url) urls.add(w.url.trim()); }
  }
  if (!urls.size){
    try {
      const txt = await (await fetch(`${SITE}/config.js`)).text();
      const proj = txt.slice(txt.indexOf('projects'), txt.indexOf('walls') > 0 ? txt.indexOf('walls') : undefined);
      for (const m of proj.matchAll(/url:\s*["'`]([^"'`]+)["'`]/g)) urls.add(m[1].trim());
      const walls = txt.slice(txt.indexOf('walls'));
      for (const m of walls.matchAll(/url:\s*["'`]([^"'`]+)["'`]/g)){
        // only http(s) targets, and skip the sourceRepo/template links that aren't slabs
        if (/^https?:\/\//i.test(m[1])) urls.add(m[1].trim());
      }
    } catch {}
  }
  return [...urls];
}

// The site's default primary provider (from the resolved owner config or config.js).
// The daily cron needs this when the active slot is empty (a fresh KV miss) so it
// warms the same provider the gallery would use by default.
async function defaultProvider(){
  const cfg = await ownerConfig();
  if (cfg?.screenshotProvider === 'thumio' || cfg?.screenshotProvider === 'microlink')
    return cfg.screenshotProvider;
  try {
    const txt = await (await fetch(`${SITE}/config.js`)).text();
    const m = txt.match(/screenshotProvider:\s*["'`](thumio|microlink)["'`]/);
    if (m) return m[1];
  } catch {}
  return 'microlink';
}

async function warmOne(url, siteDefault){
  // current crop + upload token + the world's PINNED provider (x-thumb-prov-want:
  // an owner.config thumbLock, else the store's thum.io hold, else the current
  // active provider, absent = site default)
  let token = null, existing = null, existingType = 'image/png', existingProv = 'microlink', existingTs = null, existingVer = null, want = null;
  try {
    const g = await fetch(`${SITE}/api/thumb?url=${enc(url)}`, { cache:'no-store' });
    token = g.headers.get('x-thumb-ask');
    want  = g.headers.get('x-thumb-prov-want');
    // a stand-in (the parked crop served because the active slot is empty) is NOT an
    // existing active crop: fill mode must still warm the world, and the re-touch
    // below must never re-PUT the parked bytes as if they were the active ones
    if (g.ok && !g.headers.get('x-thumb-standin')){
      existing = Buffer.from(await g.arrayBuffer());
      existingType = g.headers.get('content-type') || existingType;
      existingProv = g.headers.get('x-thumb-prov') || existingProv;
      existingTs = g.headers.get('x-thumb-ts');
      existingVer = g.headers.get('x-thumb-ver');
    }
  } catch {}
  if (!token){ return 'no-store'; }   // KV not bound on this deployment

  // ── deploy/fill mode: preserve every existing crop, warm only the gaps ──
  // On a push the owner may have just reorganised owner.config — moved a world
  // between slots, duplicated a link, added a new one. Crops are keyed by URL,
  // not slot, so a moved/duplicated link already reuses its stored crop for free.
  // This goes one further: a world that ALREADY has a crop is left exactly as it
  // is (same bytes, same look, zero quota, no chance of a fresh shot landing on a
  // weak fallback) — only a brand-new or expired link (empty active slot) gets
  // captured, so a reorg's new slabs are warm for the first visitor while nothing
  // existing is touched. The daily cron stays the one refresh/touch-up cycle, and
  // Fetch/Swap do the rest — exactly the "don't change what I've already curated
  // unless I ask or the 24h cron runs" rule.
  if (FILL_ONLY && existing) return 'kept-fill';

  const active = want === 'thumio' ? 'thumio' : want === 'microlink' ? 'microlink' : siteDefault;
  const other  = active === 'thumio' ? 'microlink' : 'thumio';

  // ── the ACTIVE slot: this world's own pinned provider ──
  let state;
  const hot = await capture(url, active);
  if (hot) state = await put(url, token, active, hot, false) ? 'fresh' : 'put-failed';
  else if (existing && existingProv === active && !tooOldToKeep(existingTs))
    // re-touch to reset the TTL so a good crop never silently expires on a bad
    // capture day — but only when it IS the pinned provider's crop. Re-PUTting
    // the other one would merely park it and leave the active slot expiring.
    // The original capture timestamp + version are preserved so the "newest
    // fetched" image stays identifiable and the gallery doesn't re-download an
    // unchanged crop.
    state = await put(url, token, existingProv, { buf: existing, type: existingType }, false, existingTs, existingVer) ? 'kept' : 'put-failed';
  else if (existing && tooOldToKeep(existingTs)) state = 'aged-out';   // stop propping it up; let the TTL take it
  else state = 'skip';                // capture failed and nothing worth keeping

  // ── the PARKED slot: the other provider, so ⇄ Swap stays instant ──
  // The spare carries the same 24h TTL as the active crop, so it needs its own
  // refresh or the Swap option quietly expires between visits.
  let altState;
  const cold = await capture(url, other);
  if (cold) altState = await put(url, token, other, cold, true) ? 'alt' : 'alt-failed';
  else {
    // capture down → re-touch the existing spare so the Swap option never
    // silently expires either (the same failsafe the active slot gets above).
    // Re-PUT under its OWN true provider tag, not `other`, so a swap doesn't
    // mislabel it. Nothing parked → simply skip (a real visitor fills it).
    const spare = await getAlt(url);
    altState = !spare ? 'no-alt'
      : tooOldToKeep(spare.ts) ? 'alt-aged-out'          // same ceiling as the active slot
      : (await put(url, token, spare.prov, spare, true, spare.ts, spare.ver) ? 'alt-kept' : 'alt-failed');
  }

  return `${state}/${altState}`;
}

const list = await worlds();
if (!list.length){ console.log('No worlds resolved from', SITE); process.exit(0); }
const siteDefault = await defaultProvider();
console.log(`Warming ${list.length} thumbnails on ${SITE} — ${FILL_ONLY ? 'FILL-ONLY (gaps only, existing crops preserved)' : 'full refresh'} — both providers per world (default: ${siteDefault})`);
const tally = {};
// Worlds whose ACTIVE slot is still empty when the run ends — a blank slab that
// the next visitor pays for. The job used to report every one of these as a
// plain success line, so a store that warmed nothing at all still went green.
const blank = [];
for (const url of list){
  const r = await warmOne(url, siteDefault);
  tally[r] = (tally[r] || 0) + 1;
  if (/^(skip|put-failed)/.test(r)) blank.push(url);
  console.log(`  ${r.padEnd(14)} ${url}`);
  // gentle on microlink's burst limit — still exactly ONE microlink capture per
  // world (the pinned side or the parked side, never both), so this paces the
  // run the same as it always did
  await new Promise(res => setTimeout(res, 1500));
}
console.log('Done:', JSON.stringify(tally));
if (blank.length){
  // ::warning:: surfaces in the Actions summary; the non-zero exit turns the run
  // RED on the full nightly pass so a cold store is visible at a glance instead
  // of hiding behind a green tick. The gap-patrol passes (FILL_ONLY) only warn:
  // they exist precisely to have another go, and their next attempt is hours,
  // not a day, away.
  console.log(`::warning::${blank.length}/${list.length} world(s) left with an EMPTY active slot — the first visitor will capture these live: ${blank.join(', ')}`);
  if (!FILL_ONLY) process.exitCode = 1;
}
