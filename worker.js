// Cloudflare Worker — money-zakat
// الذهب:   market.isagha.com/prices            (عيار 24 / 21)
// العملات: market.isagha.com/prices/currencies (دولار / ريال)
// اليورو:  سعر اليورو/دولار (ECB عبر frankfurter) × دولار/جنيه من isagha
// الاستقرار: timeout + مصادر احتياطية + آخر سعر ناجح محفوظ (Cache API) + فحوصات منطقية

// 'sell' = سعر البيع (نفس الرقم الظاهر في عنوان isagha) | 'buy' = الشراء | 'mid' = المتوسط
const PRICE_MODE = 'sell';
const WORKER_VERSION = 'v4-2026-12-01';

const FRESH_TTL = 60;            // ثانية: نفس الرد يتكرر للمستخدمين لمدة دقيقة (يحمي الموقع المصدر)
const LAST_GOOD_TTL = 7 * 86400; // آخر سعر ناجح يفضل محفوظ أسبوع
const TIMEOUT_MS = 7000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json; charset=utf-8'
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    const url0 = new URL(request.url);
    if (url0.searchParams.has('debug')) return debugInfo();

    // تشغيل يدوي للتسجيل اليومي (للتجربة): ?runSnapshot=<CRON_KEY>
    if (url0.searchParams.has('runSnapshot')) {
      if (!env.CRON_KEY || url0.searchParams.get('runSnapshot') !== env.CRON_KEY) {
        return new Response(JSON.stringify({ ok: false, error: 'forbidden' }), { status: 403, headers: CORS });
      }
      const report = await runDailySnapshots(env);
      return new Response(JSON.stringify(report, null, 2), { headers: { ...CORS, 'Cache-Control': 'no-store' } });
    }

    const cache = caches.default;
    const freshKey = new Request('https://cache.local/money-zakat/fresh');
    const goodKey  = new Request('https://cache.local/money-zakat/last-good');
    const force = url0.searchParams.has('force');

    if (!force) {
      const hit = await cache.match(freshKey);
      if (hit) return withCors(hit);
    }

    const lastGood = await readJson(cache, goodKey);
    const out = await buildPrices(lastGood);

    if (!out.ok) {
      return new Response(JSON.stringify({
        ok: false,
        error: 'failed_to_fetch_all_sources',
        message: 'تعذر الوصول لمصادر الأسعار',
        version: WORKER_VERSION,
        errors: out.errors
      }), { status: 503, headers: { ...CORS, 'Cache-Control': 'no-store' } });
    }

    const body = JSON.stringify(out);
    if (!out.stale) {
      const fresh = new Response(body, { headers: { ...CORS, 'Cache-Control': `public, max-age=${FRESH_TTL}` } });
      const good  = new Response(body, { headers: { ...CORS, 'Cache-Control': `public, max-age=${LAST_GOOD_TTL}` } });
      ctx.waitUntil(Promise.all([cache.put(freshKey, fresh), cache.put(goodKey, good)]));
    }
    return new Response(body, { headers: { ...CORS, 'Cache-Control': 'no-store' } });
  },

  // Cron Trigger: تسجيل إجمالي ثروة كل مستخدم مرة في اليوم حتى لو ما فتحش التطبيق
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDailySnapshots(env));
  }
};

/* ============================ بناء الأسعار ============================ */

async function buildPrices(lastGood) {
  const [goldR, curR, fxR, gcR] = await Promise.allSettled([fetchGold(), fetchCurrencies(), fetchCrossRates(), fetchGoldGC()]);

  const errors = [];
  [['gold', goldR], ['currencies', curR], ['crossRates', fxR], ['goldBackup', gcR]].forEach(([n, r]) => {
    if (r.status === 'rejected') errors.push(n + ': ' + (r.reason && r.reason.message || r.reason));
  });
  let gold = goldR.status === 'fulfilled' ? goldR.value : null;
  let goldSource = 'isagha';
  if (!gold && gcR.status === 'fulfilled') { gold = gcR.value; goldSource = 'golden-circle'; }
  const cur  = curR.status  === 'fulfilled' ? curR.value  : null;
  const fx   = fxR.status   === 'fulfilled' ? fxR.value   : null;

  let usd = null, sar = null, eur = null, ratesSource = null;
  if (cur && cur.USD) { usd = cur.USD; sar = cur.SAR || null; ratesSource = 'isagha'; }
  else if (fx && fx.usdEgp) { usd = { buy: fx.usdEgp, sell: fx.usdEgp }; ratesSource = 'er-api'; }
  if (!sar && fx && fx.usdEgp && fx.usdSar) { const v = fx.usdEgp / fx.usdSar; sar = { buy: v, sell: v }; }
  if (usd && fx && fx.eurUsd) eur = { buy: usd.buy * fx.eurUsd, sell: usd.sell * fx.eurUsd };

  const out = {
    version: WORKER_VERSION,
    ok: false, gold: null, rates: null, goldDetail: null, ratesDetail: null,
    asOf: new Date().toISOString(),
    sourceUpdated: (gold && gold.updatedText) || (cur && cur.updatedText) || null,
    source: 'isagha', goldSource, confidence: 'high',
    stale: false, goldStale: false, ratesStale: false, errors
  };

  if (gold) {
    out.gold = { k24: pick(gold.k24), k21: pick(gold.k21) };
    out.goldDetail = { k24: gold.k24, k21: gold.k21 };
    if (gold.derived24 || goldSource !== 'isagha') out.confidence = 'medium';
  }
  if (usd) {
    out.rates = { USD: round2(pick(usd)), EUR: eur ? round2(pick(eur)) : null, SAR: sar ? round2(pick(sar)) : null };
    out.ratesDetail = { USD: usd, EUR: eur, SAR: sar, source: ratesSource };
    if (ratesSource !== 'isagha') out.confidence = 'medium';
  }

  if (lastGood) {
    if (!out.gold && lastGood.gold) {
      out.gold = lastGood.gold; out.goldDetail = lastGood.goldDetail;
      out.stale = true; out.goldStale = true; out.goldAsOf = lastGood.goldAsOf || lastGood.asOf;
    }
    if (!out.rates && lastGood.rates) {
      out.rates = lastGood.rates; out.ratesDetail = lastGood.ratesDetail; out.stale = true; out.ratesStale = true;
    }
    if (out.rates && lastGood.rates) {
      for (const k of ['USD', 'EUR', 'SAR']) if (!out.rates[k] && lastGood.rates[k]) out.rates[k] = lastGood.rates[k];
    }
  }

  if (!out.gold || !out.rates || !out.rates.USD) return out; // ok=false
  out.ok = true;
  if (!out.goldStale) out.goldAsOf = out.asOf;
  if (out.stale) out.confidence = 'low';
  return out;
}

/* ============================ التسجيل اليومي (Cron) ============================ */
// المتطلبات: Secret باسم FIREBASE_SA (JSON الخاص بـ Service Account)، وCRON_KEY اختياري للتجربة اليدوية.
// الـ Service Account بيتخطى قواعد Firestore، فمفيش تعديل مطلوب في القواعد.

const TIMEZONE = 'Africa/Cairo'; // اليوم بيتحدد بتوقيت القاهرة

function dayKeyInTz(date, tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

async function runDailySnapshots(env) {
  const report = { ok: false, created: 0, existed: 0, skippedNoAssets: 0, skippedNoRate: 0, failed: 0, users: 0 };
  if (!env.FIREBASE_SA) { report.error = 'FIREBASE_SA secret is missing'; return report; }

  let sa;
  try { sa = JSON.parse(env.FIREBASE_SA); } catch (e) { report.error = 'FIREBASE_SA is not valid JSON'; return report; }

  // أسعار طازجة فقط — لو أي جزء قديم مش بنسجل عشان ما نبوّظش السجل
  const prices = await buildPrices(null);
  if (!prices.ok || prices.stale || !prices.gold || !prices.rates || !prices.rates.USD) {
    report.error = 'prices unavailable, nothing recorded';
    report.priceErrors = prices.errors;
    return report;
  }

  const dayKey = dayKeyInTz(new Date(), TIMEZONE);
  report.dayKey = dayKey;

  let token;
  try { token = await getAccessToken(sa); } catch (e) { report.error = 'auth failed: ' + e.message; return report; }

  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
  const auth = { Authorization: 'Bearer ' + token };
  let pageToken = '';

  do {
    const q = new URLSearchParams({ pageSize: '200' });
    ['g24', 'g21', 'sar', 'usd', 'eur', 'egp'].forEach(f => q.append('mask.fieldPaths', f));
    if (pageToken) q.set('pageToken', pageToken);
    const r = await fetch(`${base}/users?${q}`, { headers: auth });
    if (!r.ok) { report.error = 'list users failed: HTTP ' + r.status; return report; }
    const j = await r.json();

    for (const d of (j.documents || [])) {
      report.users++;
      try {
        const uid = d.name.split('/').pop();
        const f = d.fields || {};
        const a = { g24: fnum(f.g24), g21: fnum(f.g21), sar: fnum(f.sar), usd: fnum(f.usd), eur: fnum(f.eur), egp: fnum(f.egp) };

        // لو عنده عملة بدون سعر متاح، نتخطاه بدل ما نسجل رقم ناقص
        if ((a.eur > 0 && !prices.rates.EUR) || (a.sar > 0 && !prices.rates.SAR)) { report.skippedNoRate++; continue; }

        const g24val = a.g24 * prices.gold.k24;
        const gEGP   = g24val + a.g21 * prices.gold.k21;
        const cEGP   = a.sar * (prices.rates.SAR || 0) + a.usd * prices.rates.USD + a.eur * (prices.rates.EUR || 0) + a.egp;
        const total  = Math.round(gEGP + cEGP);
        if (!(total > 0)) { report.skippedNoAssets++; continue; }

        const raw = a.g24 * 6000 + a.g21 * 5250 + a.usd * 50 + a.eur * 55 + a.sar * 13.3 + a.egp; // نفس المرجع في التطبيق
        const body = { fields: {
          ts:      { integerValue: String(Date.now()) },
          dayKey:  { stringValue: dayKey },
          total:   { integerValue: String(total) },
          g24val:  { integerValue: String(Math.round(g24val)) },
          cashval: { integerValue: String(Math.round(cEGP)) },
          raw:     { doubleValue: raw },
          event:   { stringValue: 'auto' },
          source:  { stringValue: 'cron' }
        } };

        // ID ثابت لكل يوم => لو اتشغلت مرتين مفيش تكرار
        const cr = await fetch(`${base}/users/${encodeURIComponent(uid)}/snapshots?documentId=${encodeURIComponent('cron-' + dayKey)}`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (cr.ok) report.created++;
        else if (cr.status === 409) report.existed++;
        else { report.failed++; report.lastError = 'create HTTP ' + cr.status; }
      } catch (e) { report.failed++; report.lastError = String(e.message || e); }
    }
    pageToken = j.nextPageToken || '';
  } while (pageToken);

  report.ok = true;
  return report;
}

function fnum(v) {
  if (!v) return 0;
  const n = Number(v.doubleValue !== undefined ? v.doubleValue : v.integerValue);
  return isFinite(n) && n > 0 ? n : 0;
}

// OAuth لحساب الخدمة: JWT موقّع RS256 بـ WebCrypto
async function getAccessToken(sa) {
  const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = enc({ alg: 'RS256', typ: 'JWT' }) + '.' + enc({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600
  });
  const pem = String(sa.private_key).replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + unsigned + '.' + b64u(sig)
  });
  if (!r.ok) throw new Error('token HTTP ' + r.status);
  const j = await r.json();
  if (!j.access_token) throw new Error('no access_token');
  return j.access_token;
}

/* ============================ المصادر ============================ */

async function fetchGold() {
  const html = await getText('https://market.isagha.com/prices', {
    'Accept': 'text/html,application/xhtml+xml',
    'Accept-Language': 'ar,en;q=0.9',
    'Referer': 'https://market.isagha.com/'
  });
  const text = htmlToText(html);

  // الجدول: عيار 24 | بيع | الفجوة | شراء | الفجوة ...
  let k24 = tableGold(text, 24);
  let k21 = tableGold(text, 21);
  let derived24 = false;

  // احتياطي: كروت "سعر الذهب الآن": عيار 21 ▼ شراء X بيع Y
  if (!k21) k21 = cardGold(text, 21);
  if (!k24) k24 = cardGold(text, 24);

  if (k21 && !k24) { k24 = scaleGold(k21, 24 / 21); derived24 = true; }
  if (k24 && !k21) { k21 = scaleGold(k24, 21 / 24); }

  if (!k24 || !k21) throw new Error('isagha gold parse failed');

  // فحص منطقي: 21 لازم يكون قريب من 24×0.875
  const ratio = k21.sell / k24.sell;
  if (ratio < 0.84 || ratio > 0.91) throw new Error('isagha gold ratio check failed');

  const u = text.match(/آخر تحديث:\s*([^|]{4,60}?\d{1,2}:\d{2}\s*[صم])/);
  return { k24, k21, derived24, updatedText: u ? u[1].trim() : null };
}

// مصدر احتياطي: Golden Circle (سعر محلي مصري، قريب من iSagha). لو الصفحة بتتحمل بالـ JavaScript بس هيفشل بهدوء.
async function fetchGoldGC() {
  const html = await getText('https://golden-circle.net/en/prices', { 'Accept': 'text/html', 'Accept-Language': 'en,ar;q=0.9' });
  const text = htmlToText(html);
  const get = (k) => {
    const re = new RegExp(k + '\\s*Karat\\s*[—–-]?\\s*(\\d[\\d,]*\\.?\\d*)\\s*EGP\\s*(\\d[\\d,]*\\.?\\d*)\\s*EGP', 'g');
    for (const m of text.matchAll(re)) {
      const a = num(m[1]), b = num(m[2]);
      const sell = Math.max(a, b), buy = Math.min(a, b);
      if (validGold(sell, buy)) return { sell, buy };
    }
    return null;
  };
  const k24 = get(24), k21 = get(21);
  if (!k24 || !k21) throw new Error('golden-circle parse failed');
  const ratio = k21.sell / k24.sell;
  if (ratio < 0.84 || ratio > 0.91) throw new Error('golden-circle ratio check failed');
  const u = text.match(/Last update:\s*([^|]{5,60}?(?:AM|PM))/i);
  return { k24, k21, derived24: false, updatedText: u ? u[1].trim() : null };
}

function tableGold(text, karat) {
  const re = new RegExp(
    'عيار\\s*' + karat + '\\s+(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م\\s+(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م\\s+(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م', 'g');
  for (const m of text.matchAll(re)) {
    const a = num(m[1]), gap = num(m[2]), c = num(m[3]);
    const sell = Math.max(a, c), buy = Math.min(a, c);
    if (validGold(sell, buy) && gap < buy * 0.2) return { sell, buy };
  }
  return null;
}

function cardGold(text, karat) {
  const re = new RegExp(
    'عيار\\s*' + karat + '\\s*[▲▼]?\\s*شراء\\s*(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م\\s*بيع\\s*(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م', 'g');
  for (const m of text.matchAll(re)) {
    const buy = num(m[1]), sell = num(m[2]);
    if (validGold(sell, buy)) return { sell, buy };
  }
  return null;
}

function validGold(sell, buy) {
  return sell >= buy && sell > 1000 && sell < 100000 && (sell - buy) / sell < 0.08;
}
function scaleGold(g, f) { return { sell: g.sell * f, buy: g.buy * f }; }

async function fetchCurrencies() {
  const html = await getText('https://market.isagha.com/prices/currencies', {
    'Accept': 'text/html,application/xhtml+xml',
    'Accept-Language': 'ar,en;q=0.9',
    'Referer': 'https://market.isagha.com/'
  });
  const text = htmlToText(html);
  const out = {
    USD: tableCur(text, 'الدولار الأمريكي', 10, 300),
    SAR: tableCur(text, 'الريال السعودي', 2, 80)
  };
  if (!out.USD) throw new Error('isagha currency parse failed');
  const u = text.match(/آخر تحديث:\s*([^|]{4,60}?\d{1,2}:\d{2}\s*[صم])/);
  out.updatedText = u ? u[1].trim() : null;
  return out;
}

function tableCur(text, name, lo, hi) {
  // صف الجدول: الاسم | بيع | شراء
  const re1 = new RegExp(name + '\\s+(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م\\s+(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م', 'g');
  for (const m of text.matchAll(re1)) {
    const a = num(m[1]), b = num(m[2]);
    const sell = Math.max(a, b), buy = Math.min(a, b);
    if (buy > lo && sell < hi && (sell - buy) / sell < 0.05) return { sell, buy };
  }
  // احتياطي: الاسم ▼ شراء X بيع Y
  const re2 = new RegExp(name + '\\s*[▲▼]?\\s*شراء\\s*(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م\\s*بيع\\s*(\\d[\\d,]*\\.?\\d*)\\s*ج\\.?\\s*م', 'g');
  for (const m of text.matchAll(re2)) {
    const buy = num(m[1]), sell = num(m[2]);
    if (buy > lo && sell < hi && sell >= buy) return { sell, buy };
  }
  return null;
}

// اليورو/دولار من ECB (frankfurter) ثم open.er-api — بدون مفاتيح
async function fetchCrossRates() {
  const res = { eurUsd: null, usdEgp: null, usdSar: null };
  try {
    const j = JSON.parse(await getText('https://api.frankfurter.app/latest?from=EUR&to=USD'));
    if (j && j.rates && j.rates.USD > 0.5 && j.rates.USD < 2) res.eurUsd = j.rates.USD;
  } catch (e) {}
  try {
    const j = JSON.parse(await getText('https://open.er-api.com/v6/latest/USD'));
    if (j && j.rates) {
      if (j.rates.EGP > 10 && j.rates.EGP < 300) res.usdEgp = j.rates.EGP;
      if (j.rates.SAR > 3 && j.rates.SAR < 4) res.usdSar = j.rates.SAR;
      if (!res.eurUsd && j.rates.EUR > 0.5 && j.rates.EUR < 2) res.eurUsd = 1 / j.rates.EUR;
    }
  } catch (e) {}
  if (!res.eurUsd && !res.usdEgp) throw new Error('cross rates failed');
  return res;
}

/* ============================ أدوات ============================ */

async function getText(url, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, ...(headers || {}) },
      signal: ctrl.signal,
      cf: { cacheTtl: 30, cacheEverything: true }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
    return await r.text();
  } finally { clearTimeout(t); }
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e]/g, '')
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/\s+/g, ' ');
}

function num(s) { return parseFloat(String(s).replace(/,/g, '')); }
function round2(n) { return Math.round(n * 100) / 100; }
function pick(p) {
  const v = PRICE_MODE === 'buy' ? p.buy : PRICE_MODE === 'mid' ? (p.buy + p.sell) / 2 : p.sell;
  return Math.round(v * 100) / 100;
}
async function readJson(cache, key) {
  try { const r = await cache.match(key); return r ? await r.json() : null; } catch (e) { return null; }
}
function withCors(resp) {
  const r = new Response(resp.body, resp);
  Object.entries(CORS).forEach(([k, v]) => r.headers.set(k, v));
  return r;
}

/* ============================ تشخيص: /?debug=1 ============================ */
async function debugInfo() {
  const res = {};
  for (const [name, url] of [['gold', 'https://market.isagha.com/prices'], ['currencies', 'https://market.isagha.com/prices/currencies']]) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ar,en;q=0.9' } });
      const html = await r.text();
      const text = htmlToText(html);
      const idx = [...text.matchAll(/عيار\s*24|الدولار الأمريكي/g)].slice(0, 4).map(m => text.slice(Math.max(0, m.index - 40), m.index + 220));
      res[name] = { status: r.status, htmlLength: html.length, textStart: text.slice(0, 200), around: idx };
    } catch (e) { res[name] = { error: String(e) }; }
  }
  try { res.parsedGold = await fetchGold(); } catch (e) { res.parsedGold = 'ERR: ' + e.message; }
  try { res.parsedCurrencies = await fetchCurrencies(); } catch (e) { res.parsedCurrencies = 'ERR: ' + e.message; }
  try { res.crossRates = await fetchCrossRates(); } catch (e) { res.crossRates = 'ERR: ' + e.message; }
  return new Response(JSON.stringify(res, null, 2), { headers: { ...CORS, 'Cache-Control': 'no-store' } });
}
