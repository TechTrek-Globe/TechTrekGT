// TechTrek Wayfinder - Shared Server-Side FX Helper
// Fetches official daily NBP (National Bank of Poland) Table A mid rates (api.nbp.pl)
// with open.er-api.com secondary fallback, isolate-level memory cache, and static fallback.
// Supports PLN, USD, EUR, and GBP with exact rate-lock metadata for wayfinder_expenses.

export const ALLOWED_CURRENCIES = ['PLN', 'USD', 'EUR', 'GBP'];

export const FALLBACK_PLN_PER_UNIT = {
  PLN: 1.0,
  USD: 3.73,
  EUR: 4.30,
  GBP: 4.95,
};

const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

let cachedSnapshot = null; // { plnPerUnit, source, effectiveDate, fetchedAt }
let inFlightPromise = null;

export function normalizeCurrency(currency = 'PLN') {
  const code = String(currency || 'PLN').trim().toUpperCase();
  return ALLOWED_CURRENCIES.includes(code) ? code : 'PLN';
}

export function isValidCurrency(currency) {
  const code = String(currency || '').trim().toUpperCase();
  return ALLOWED_CURRENCIES.includes(code);
}

async function fetchNbpSnapshot() {
  const res = await fetch('https://api.nbp.pl/api/exchangerates/tables/A/?format=json', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`NBP HTTP ${res.status}`);
  const tables = await res.json();
  const tableA = Array.isArray(tables) ? tables[0] : null;
  const entries = tableA?.rates || [];
  const byCode = new Map(entries.map((r) => [String(r.code || '').toUpperCase(), Number(r.mid)]));
  const usd = byCode.get('USD');
  const eur = byCode.get('EUR');
  const gbp = byCode.get('GBP');
  if (!(usd > 0) || !(eur > 0) || !(gbp > 0)) {
    throw new Error('NBP payload missing USD/EUR/GBP rates');
  }
  return {
    plnPerUnit: { PLN: 1.0, USD: usd, EUR: eur, GBP: gbp },
    source: 'nbp',
    effectiveDate: tableA?.effectiveDate || new Date().toISOString().slice(0, 10),
    fetchedAt: Date.now(),
  };
}

async function fetchOpenErSnapshot() {
  const res = await fetch('https://open.er-api.com/v6/latest/USD', {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`open.er-api HTTP ${res.status}`);
  const data = await res.json();
  const pln = Number(data?.rates?.PLN);
  const eurPerUsd = Number(data?.rates?.EUR);
  const gbpPerUsd = Number(data?.rates?.GBP);
  if (!(pln > 0)) throw new Error('open.er-api missing PLN rate');
  const eur = eurPerUsd > 0 ? pln / eurPerUsd : FALLBACK_PLN_PER_UNIT.EUR;
  const gbp = gbpPerUsd > 0 ? pln / gbpPerUsd : FALLBACK_PLN_PER_UNIT.GBP;
  return {
    plnPerUnit: { PLN: 1.0, USD: pln, EUR: eur, GBP: gbp },
    source: 'open.er-api',
    effectiveDate: new Date().toISOString().slice(0, 10),
    fetchedAt: Date.now(),
  };
}

/**
 * Returns isolate-cached FX snapshot ({ plnPerUnit, source, effectiveDate }).
 */
export async function getPlnRateSnapshot() {
  if (cachedSnapshot && Date.now() - cachedSnapshot.fetchedAt < CACHE_TTL_MS) {
    return cachedSnapshot;
  }
  if (inFlightPromise) return inFlightPromise;

  inFlightPromise = (async () => {
    try {
      const snap = await fetchNbpSnapshot();
      cachedSnapshot = snap;
      return snap;
    } catch (nbpErr) {
      console.warn('[fx] NBP fetch failed, trying open.er-api:', nbpErr?.message);
      try {
        const snap = await fetchOpenErSnapshot();
        cachedSnapshot = snap;
        return snap;
      } catch (erErr) {
        console.warn('[fx] secondary FX fetch failed, using static fallback:', erErr?.message);
        return {
          plnPerUnit: { ...FALLBACK_PLN_PER_UNIT },
          source: 'fallback',
          effectiveDate: new Date().toISOString().slice(0, 10),
          fetchedAt: Date.now(),
        };
      }
    } finally {
      inFlightPromise = null;
    }
  })();

  return inFlightPromise;
}

/**
 * Convert an expense amount to USD and return FX rate-lock metadata for D1 persistence.
 * Optionally accepts a user-supplied manualRate (units of currency -> USD multiplier).
 *
 * @param {number} amountOriginal
 * @param {string} currencyOriginal
 * @param {{ manualRate?: number|null, rateDate?: string|null, rateSource?: string|null }} [options]
 */
export async function computeUsdConversion(amountOriginal, currencyOriginal = 'PLN', options = {}) {
  const amount = Number(amountOriginal);
  const currency = normalizeCurrency(currencyOriginal);
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      amountUsd: 0,
      exchangeRate: 1.0,
      exchangeRateDate: new Date().toISOString().slice(0, 10),
      exchangeRateSource: 'none',
      isConverted: 0,
    };
  }

  if (currency === 'USD') {
    return {
      amountUsd: round2(amount),
      exchangeRate: 1.0,
      exchangeRateDate: options.rateDate || new Date().toISOString().slice(0, 10),
      exchangeRateSource: options.rateSource || 'native',
      isConverted: 0,
    };
  }

  const manualRate = Number(options.manualRate);
  if (Number.isFinite(manualRate) && manualRate > 0) {
    return {
      amountUsd: round2(amount * manualRate),
      exchangeRate: round4(manualRate),
      exchangeRateDate: options.rateDate || new Date().toISOString().slice(0, 10),
      exchangeRateSource: options.rateSource || 'manual',
      isConverted: 1,
    };
  }

  const snapshot = await getPlnRateSnapshot();
  const plnPerUnit = snapshot.plnPerUnit || FALLBACK_PLN_PER_UNIT;
  const fromPln = Number(plnPerUnit[currency]) > 0 ? Number(plnPerUnit[currency]) : 1.0;
  const usdPln = Number(plnPerUnit.USD) > 0 ? Number(plnPerUnit.USD) : FALLBACK_PLN_PER_UNIT.USD;
  const rateToUsd = fromPln / usdPln;

  return {
    amountUsd: round2(amount * rateToUsd),
    exchangeRate: round4(rateToUsd),
    exchangeRateDate: options.rateDate || snapshot.effectiveDate || new Date().toISOString().slice(0, 10),
    exchangeRateSource: options.rateSource || snapshot.source || 'fallback',
    isConverted: 1,
  };
}
