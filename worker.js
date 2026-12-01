// Cloudflare Worker — money-zakat
// الذهب:   market.isagha.com/prices            (عيار 24 / 21)
// العملات: market.isagha.com/prices/currencies (دولار / ريال)
// اليورو:  سعر اليورو/دولار (ECB عبر frankfurter) × دولار/جنيه من isagha
// الاستقرار: timeout + مصادر احتياطية + آخر سعر ناجح محفوظ (Cache API) + فحوصات منطقية

// 'sell' = سعر البيع (نفس الرقم الظاهر في عنوان isagha) | 'buy' = الشراء | 'mid' = المتوسط
const PRICE_MODE = 'sell';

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

    const cache = caches.default;
    const freshKey = new Request('https://cache.local/money-zakat/fresh');
    const goodKey  = new Request('https://cache.local/money-zakat/last-good');
    const force = new URL(request.url).searchParams.has('force');

    if (!force) {
      const hit = await cache.match(freshKey);
      if (hit) return withCors(hit);
    }

    const lastGood = await readJson(cache, goodKey);

    const [goldR, curR, fxR] = await Promise.allSettled([
      fetchGold(),
      fetchCurrencies(),
      fetchCrossRates()
    ]);

    const errors = [];
    [['gold', goldR], ['currencies', curR], ['crossRates', fxR]].forEach(([n, r]) => {
      if (r.status === 'rejected') errors.push(n + ': ' + (r.reason && r.reason.message || r.reason));
    });
    const gold = goldR.status === 'fulfilled' ? goldR.value : null;
    const cur  = curR.status  === 'fulfilled' ? curR.value  : null;
    const fx   = fxR.status   === 'fulfilled' ? fxR.value   : null;

    // ---- العملات: isagha أولاً، وإلا open.er-api ----
    let usd = null, sar = null, eur = null;
    let ratesSource = null;
    if (cur && cur.USD) {
      usd = cur.USD; sar = cur.SAR || null; ratesSource = 'isagha';
    } else if (fx && fx.usdEgp) {
      usd = { buy: fx.usdEgp, sell: fx.usdEgp }; ratesSource = 'er-api';
    }
    if (!sar && fx && fx.usdEgp && fx.usdSar) {
      const v = fx.usdEgp / fx.usdSar; sar = { buy: v, sell: v };
    }
    if (usd && fx && fx.eurUsd) {
      eur = { buy: usd.buy * fx.eurUsd, sell: usd.sell * fx.eurUsd };
    }

    const out = {
      ok: false,
      gold: null,
      rates: null,
      goldDetail: null,
      ratesDetail: null,
      asOf: new Date().toISOString(),
      sourceUpdated: (gold && gold.updatedText) || (cur && cur.updatedText) || null,
      source: 'isagha',
      confidence: 'high',
      stale: false,
      goldStale: false,
      ratesStale: false,
      errors
    };

    if (gold) {
      out.gold = { k24: pick(gold.k24), k21: pick(gold.k21) };
      out.goldDetail = { k24: gold.k24, k21: gold.k21 };
      if (gold.derived24) out.confidence = 'medium';
    }
    if (usd) {
      out.rates = {
        USD: round2(pick(usd)),
        EUR: eur ? round2(pick(eur)) : null,
        SAR: sar ? round2(pick(sar)) : null
      };
      out.ratesDetail = { USD: usd, EUR: eur, SAR: sar, source: ratesSource };
      if (ratesSource !== 'isagha') out.confidence = 'medium';
    }

    // ---- أي جزء ناقص يتكمل من آخر سعر ناجح ----
    if (lastGood) {
      if (!out.gold && lastGood.gold)   { out.gold = lastGood.gold; out.goldDetail = lastGood.goldDetail; out.stale = true; out.goldStale = true; out.goldAsOf = lastGood.goldAsOf || lastGood.asOf; }
      if (!out.rates && lastGood.rates) { out.rates = lastGood.rates; out.ratesDetail = lastGood.ratesDetail; out.stale = true; out.ratesStale = true; }
      if (out.rates && lastGood.rates) {
        for (const k of ['USD', 'EUR', 'SAR']) if (!out.rates[k] && lastGood.rates[k]) out.rates[k] = lastGood.rates[k];
      }
    }

    if (!out.gold || !out.rates || !out.rates.USD) {
      return new Response(JSON.stringify({
        ok: false,
        error: 'failed_to_fetch_all_sources',
        message: 'تعذر الوصول لمصادر الأسعار'
      }), { status: 503, headers: { ...CORS, 'Cache-Control': 'no-store' } });
    }

    out.ok = true;
    if (!out.goldStale) out.goldAsOf = out.asOf;
    if (out.stale) out.confidence = 'low';
    const body = JSON.stringify(out);

    if (!out.stale) {
      const fresh = new Response(body, { headers: { ...CORS, 'Cache-Control': `public, max-age=${FRESH_TTL}` } });
      const good  = new Response(body, { headers: { ...CORS, 'Cache-Control': `public, max-age=${LAST_GOOD_TTL}` } });
      ctx.waitUntil(Promise.all([cache.put(freshKey, fresh), cache.put(goodKey, good)]));
    }
    return new Response(body, { headers: { ...CORS, 'Cache-Control': 'no-store' } });
  }
};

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
