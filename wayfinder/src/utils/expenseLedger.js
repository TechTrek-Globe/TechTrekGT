// TechTrek Wayfinder - Multi-Currency Expense Ledger & Debt Settle-Up Engine
// Provides full-precision multi-currency normalization, exact-cent split distribution,
// direct vs. greedy bipartite minimum-transfer settlement, FX variance, and RFC 4180 CSV export.

export const DEFAULT_CURRENCY = 'PLN';

export const DEFAULT_EXCHANGE_RATES = {
  PLN: 1.0,
  USD: 3.73,  // NBP reference fallback until /api/wayfinder/exchange-rate hydrates
  EUR: 4.30,
  GBP: 4.95
};

let dynamicExchangeRates = { ...DEFAULT_EXCHANGE_RATES };

try {
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem('wayfinder_pln_usd_rate');
    if (raw) {
      const parsed = JSON.parse(raw);
      const plnPerUnit = parsed?.plnPerUnit || {};
      if (Number(plnPerUnit.USD) > 0) dynamicExchangeRates.USD = Number(plnPerUnit.USD);
      else if (Number(parsed?.usdToPln) > 0) dynamicExchangeRates.USD = Number(parsed.usdToPln);
      if (Number(plnPerUnit.EUR) > 0) dynamicExchangeRates.EUR = Number(plnPerUnit.EUR);
      else if (Number(parsed?.eurToPln) > 0) dynamicExchangeRates.EUR = Number(parsed.eurToPln);
      if (Number(plnPerUnit.GBP) > 0) dynamicExchangeRates.GBP = Number(plnPerUnit.GBP);
      else if (Number(parsed?.gbpToPln) > 0) dynamicExchangeRates.GBP = Number(parsed.gbpToPln);
    }
  }
} catch {
  // Ignore unavailable storage (Node tests / private mode)
}

const toCents = (val) => Math.round(Number(val || 0) * 100);
const fromCents = (cents) => Math.round(Number(cents || 0)) / 100;

export function setDynamicExchangeRates(plnPerUnit = {}) {
  if (!plnPerUnit || typeof plnPerUnit !== 'object') return;
  for (const code of ['USD', 'EUR', 'GBP']) {
    const val = Number(plnPerUnit[code]);
    if (val > 0 && Number.isFinite(val)) {
      dynamicExchangeRates[code] = val;
    }
  }
}

export function getExchangeRates() {
  return { ...dynamicExchangeRates };
}

/**
 * Unrounded full-precision currency conversion for internal aggregation.
 */
export function convertCurrencyRaw(amount, fromCurrency = DEFAULT_CURRENCY, toCurrency = DEFAULT_CURRENCY, customRates = {}) {
  const from = String(fromCurrency || DEFAULT_CURRENCY).toUpperCase();
  const to = String(toCurrency || DEFAULT_CURRENCY).toUpperCase();
  const num = Number(amount) || 0;
  if (from === to) return num;

  const rates = { ...dynamicExchangeRates, ...customRates };
  const fromRate = Number(rates[from]) > 0 ? Number(rates[from]) : 1.0;
  const toRate = Number(rates[to]) > 0 ? Number(rates[to]) : 1.0;

  return (num * fromRate) / toRate;
}

/**
 * Convert an amount from one currency to another, rounded to 2 decimals for display.
 */
export function convertCurrency(amount, fromCurrency = DEFAULT_CURRENCY, toCurrency = DEFAULT_CURRENCY, customRates = {}) {
  const target = convertCurrencyRaw(amount, fromCurrency, toCurrency, customRates);
  return Math.round(target * 100) / 100;
}

/**
 * Format currency with appropriate symbol and precision.
 */
export function formatCurrency(amount, currency = DEFAULT_CURRENCY) {
  const num = Number(amount) || 0;
  const cur = String(currency || DEFAULT_CURRENCY).toUpperCase();

  switch (cur) {
    case 'USD':
      return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'EUR':
      return `€${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'GBP':
      return `£${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'PLN':
    default:
      return `${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} zł`;
  }
}

/**
 * Compute FX variance between a locked expense USD rate and live NBP rates.
 * Returns null if expense is native USD or lacks a locked rate.
 */
export function computeFxVariance(expense, customRates = {}) {
  if (!expense) return null;
  const cur = String(expense.currency_original || DEFAULT_CURRENCY).toUpperCase();
  if (cur === 'USD') return null;
  const lockedRate = Number(expense.exchange_rate);
  if (!Number.isFinite(lockedRate) || lockedRate <= 0) return null;

  const liveRateToUsd = convertCurrencyRaw(1, cur, 'USD', customRates);
  if (!Number.isFinite(liveRateToUsd) || liveRateToUsd <= 0) return null;

  const deltaPct = ((liveRateToUsd - lockedRate) / lockedRate) * 100;
  return {
    lockedRate: Math.round(lockedRate * 10000) / 10000,
    liveRate: Math.round(liveRateToUsd * 10000) / 10000,
    deltaPct: Math.round(deltaPct * 10) / 10,
    rateDate: expense.exchange_rate_date || null,
    rateSource: expense.exchange_rate_source || 'nbp',
  };
}

/**
 * Compute cumulative settled cents for a specific split_id from settlements list.
 */
export function getSplitSettledAmount(split, settlements = []) {
  if (!split) return { settled: 0, remaining: 0, isPartial: false, isFull: false };
  const owedCents = toCents(split.amount_owed);
  let settledCents = 0;
  for (const st of settlements) {
    if (st.split_id && st.split_id === split.id) {
      settledCents += toCents(st.amount);
    }
  }
  if (Number(split.is_settled) === 1 && settledCents === 0) {
    settledCents = owedCents;
  }
  const capped = Math.min(settledCents, owedCents);
  const remainingCents = Math.max(0, owedCents - settledCents);
  return {
    settled: fromCents(capped),
    remaining: fromCents(remainingCents),
    isPartial: settledCents > 0 && remainingCents > 0,
    isFull: Number(split.is_settled) === 1 || (owedCents > 0 && remainingCents === 0),
  };
}

/**
 * Split a total amount equally across participants, distributing remainder cents.
 * Guarantees sum of split amounts equals totalAmount and sum of percentages equals 100.00%.
 */
export function splitEqually(totalAmount, participants = []) {
  if (!participants.length || Number(totalAmount) <= 0) return [];
  const totalCents = toCents(totalAmount);
  const count = participants.length;
  const baseCents = Math.floor(totalCents / count);
  const remCents = totalCents - baseCents * count;
  const baseBp = Math.floor(10000 / count);
  const remBp = 10000 - baseBp * count;

  return participants.map((p, idx) => {
    const personCents = baseCents + (idx < remCents ? 1 : 0);
    const personBp = baseBp + (idx < remBp ? 1 : 0);
    return {
      userId: p.id || p.userId,
      userName: p.name || p.userName || 'Member',
      amountOwed: fromCents(personCents),
      percentage: personBp / 100
    };
  });
}

/**
 * Calculate net balances, direct pairwise debts, and simplified minimum-transfer plan.
 * Accumulates in full floating-point precision and rounds only at output boundaries.
 */
export function calculateSettleUp(expenses = [], settlements = [], displayCurrency = DEFAULT_CURRENCY, customRates = {}) {
  const balances = {}; // userId -> { id, name, paidRaw, owedRaw, settlementsPaidRaw, settlementsReceivedRaw }
  const totalSpendByCurrency = { PLN: 0, USD: 0, EUR: 0, GBP: 0 };
  const directDebts = {}; // `${fromId}::${toId}` -> raw amount in displayCurrency
  const namesById = {};
  let totalExpeditionRaw = 0;

  const ensureUser = (id, name = 'Member') => {
    if (!id) return;
    if (!balances[id]) {
      balances[id] = { id, name, paidRaw: 0, owedRaw: 0, settlementsPaidRaw: 0, settlementsReceivedRaw: 0 };
    } else if (name && balances[id].name === 'Member' && name !== 'Member') {
      balances[id].name = name;
    }
    if (name && (!namesById[id] || namesById[id] === 'Member')) {
      namesById[id] = name;
    }
  };

  const addDirectDebt = (fromId, toId, rawAmt) => {
    if (!fromId || !toId || fromId === toId || rawAmt === 0) return;
    const forwardKey = `${fromId}::${toId}`;
    const reverseKey = `${toId}::${fromId}`;
    if (directDebts[reverseKey]) {
      const net = directDebts[reverseKey] - rawAmt;
      if (net > 0) {
        directDebts[reverseKey] = net;
      } else if (net < 0) {
        delete directDebts[reverseKey];
        directDebts[forwardKey] = Math.abs(net);
      } else {
        delete directDebts[reverseKey];
      }
    } else {
      directDebts[forwardKey] = (directDebts[forwardKey] || 0) + rawAmt;
    }
  };

  // 1. Process all expenses using full-precision conversion
  for (const exp of expenses) {
    const payerId = exp.paid_by_user_id || exp.user_id || exp.payerId;
    const payerName = exp.paid_by_name || exp.payerName || 'Member';
    const currency = String(exp.currency_original || exp.currency || DEFAULT_CURRENCY).toUpperCase();
    const rawAmount = Number(exp.amount_original || exp.amount || 0);

    totalSpendByCurrency[currency] = (totalSpendByCurrency[currency] || 0) + rawAmount;

    const amountInDisplayRaw = convertCurrencyRaw(rawAmount, currency, displayCurrency, customRates);
    totalExpeditionRaw += amountInDisplayRaw;

    ensureUser(payerId, payerName);
    if (balances[payerId]) {
      balances[payerId].paidRaw += amountInDisplayRaw;
    }

    const splits = exp.splits || [];
    if (splits.length > 0) {
      for (const split of splits) {
        const debtorId = split.user_id || split.userId;
        const debtorName = split.user_name || split.userName || 'Member';
        ensureUser(debtorId, debtorName);

        const splitOwed = Number(split.amount_owed || split.amount || 0);
        const splitInDisplayRaw = convertCurrencyRaw(splitOwed, currency, displayCurrency, customRates);

        if (balances[debtorId]) {
          balances[debtorId].owedRaw += splitInDisplayRaw;
        }
        if (debtorId && payerId && debtorId !== payerId) {
          addDirectDebt(debtorId, payerId, splitInDisplayRaw);
        }
      }
    } else if (balances[payerId]) {
      balances[payerId].owedRaw += amountInDisplayRaw;
    }
  }

  // 2. Process recorded settlements (fromUser paid toUser)
  for (const set of settlements) {
    const fromId = set.from_user_id || set.fromUserId;
    const toId = set.to_user_id || set.toUserId;
    const fromName = set.from_user_name || set.fromUserName || 'Member';
    const toName = set.to_user_name || set.toUserName || 'Member';
    const currency = String(set.currency || DEFAULT_CURRENCY).toUpperCase();
    const rawAmount = Number(set.amount || 0);
    const inDisplayRaw = convertCurrencyRaw(rawAmount, currency, displayCurrency, customRates);

    ensureUser(fromId, fromName);
    ensureUser(toId, toName);

    if (balances[fromId]) balances[fromId].settlementsPaidRaw += inDisplayRaw;
    if (balances[toId]) balances[toId].settlementsReceivedRaw += inDisplayRaw;
    addDirectDebt(toId, fromId, inDisplayRaw);
  }

  // 3. Round final per-person balances to exact cents
  const balanceList = Object.values(balances).map((b) => {
    const paidCents = toCents(b.paidRaw);
    const owedCents = toCents(b.owedRaw);
    const sentCents = toCents(b.settlementsPaidRaw);
    const recCents = toCents(b.settlementsReceivedRaw);
    const netCents = toCents(b.paidRaw - b.owedRaw + b.settlementsPaidRaw - b.settlementsReceivedRaw);
    return {
      id: b.id,
      name: b.name,
      paid: fromCents(paidCents),
      owed: fromCents(owedCents),
      settlementsPaid: fromCents(sentCents),
      settlementsReceived: fromCents(recCents),
      net: fromCents(netCents)
    };
  });

  // 4. Direct pairwise transfers (unsimplified)
  const directTransfers = Object.entries(directDebts)
    .map(([key, rawAmt], idx) => {
      const [fromUserId, toUserId] = key.split('::');
      const amt = fromCents(toCents(rawAmt));
      return {
        id: `dtx-${fromUserId}-${toUserId}-${idx}`,
        fromUserId,
        fromUserName: namesById[fromUserId] || 'Member',
        toUserId,
        toUserName: namesById[toUserId] || 'Member',
        amount: amt,
        currency: displayCurrency
      };
    })
    .filter((t) => t.amount > 0.01)
    .sort((a, b) => b.amount - a.amount);

  // 5. Greedy minimum-transfer debt simplification in integer cents
  const creditors = balanceList
    .filter((b) => toCents(b.net) > 1)
    .map((b) => ({ ...b, netCents: toCents(b.net) }))
    .sort((a, b) => b.netCents - a.netCents);

  const debtors = balanceList
    .filter((b) => toCents(b.net) < -1)
    .map((b) => ({ ...b, netCents: Math.abs(toCents(b.net)) }))
    .sort((a, b) => b.netCents - a.netCents);

  const transfers = [];
  let cIdx = 0;
  let dIdx = 0;

  while (cIdx < creditors.length && dIdx < debtors.length) {
    const creditor = creditors[cIdx];
    const debtor = debtors[dIdx];
    const settleCents = Math.min(creditor.netCents, debtor.netCents);

    if (settleCents > 1) {
      transfers.push({
        id: `tx-${debtor.id}-${creditor.id}-${transfers.length}`,
        fromUserId: debtor.id,
        fromUserName: debtor.name,
        toUserId: creditor.id,
        toUserName: creditor.name,
        amount: fromCents(settleCents),
        currency: displayCurrency
      });
    }

    creditor.netCents -= settleCents;
    debtor.netCents -= settleCents;

    if (creditor.netCents <= 1) cIdx++;
    if (debtor.netCents <= 1) dIdx++;
  }

  return {
    balances: balanceList,
    transfers,
    directTransfers,
    totalSpendByCurrency,
    totalExpeditionInDisplay: fromCents(toCents(totalExpeditionRaw))
  };
}

/**
 * Compute itemized category breakdown for a specific person.
 */
export function computePersonCategoryBreakdown(expenses = [], personId, displayCurrency = DEFAULT_CURRENCY, customRates = {}) {
  const categories = ['flight', 'lodging', 'transit', 'activity', 'dining', 'market', 'other'];
  const breakdown = {};
  for (const cat of categories) {
    breakdown[cat] = { paidByPerson: 0, shareOwed: 0, settled: 0 };
  }

  const normalizeCat = (cat) => {
    const c = String(cat || 'other').toLowerCase();
    if (c === 'hotel') return 'lodging';
    if (c === 'train' || c === 'rail') return 'transit';
    if (c === 'restaurant') return 'dining';
    if (c === 'excursion' || c === 'tour') return 'activity';
    return categories.includes(c) ? c : 'other';
  };

  for (const exp of expenses) {
    const payerId = exp.paid_by_user_id || exp.user_id;
    const cat = normalizeCat(exp.category);
    const cur = exp.currency_original || exp.currency || DEFAULT_CURRENCY;
    const amount = Number(exp.amount_original || exp.amount || 0);

    if (payerId === personId) {
      breakdown[cat].paidByPerson += convertCurrencyRaw(amount, cur, displayCurrency, customRates);
    }

    for (const split of exp.splits || []) {
      if (split.user_id === personId) {
        const splitInDisplay = convertCurrencyRaw(Number(split.amount_owed || split.amount || 0), cur, displayCurrency, customRates);
        breakdown[cat].shareOwed += splitInDisplay;
        if (split.is_settled) {
          breakdown[cat].settled += splitInDisplay;
        }
      }
    }
  }

  for (const cat of categories) {
    breakdown[cat].paidByPerson = fromCents(toCents(breakdown[cat].paidByPerson));
    breakdown[cat].shareOwed = fromCents(toCents(breakdown[cat].shareOwed));
    breakdown[cat].settled = fromCents(toCents(breakdown[cat].settled));
  }

  return breakdown;
}

/**
 * Compute payment methods breakdown for expenses paid by a specific person.
 */
export function computePersonPaymentMethods(expenses = [], personId, displayCurrency = DEFAULT_CURRENCY, customRates = {}) {
  const methodMap = {};

  for (const exp of expenses) {
    const payerId = exp.paid_by_user_id || exp.user_id;
    if (payerId !== personId) continue;

    const rawMethod = (exp.payment_method || '').trim() || 'Unknown';
    const cur = exp.currency_original || exp.currency || DEFAULT_CURRENCY;
    const inDisplay = convertCurrencyRaw(Number(exp.amount_original || exp.amount || 0), cur, displayCurrency, customRates);

    if (!methodMap[rawMethod]) {
      methodMap[rawMethod] = { method: rawMethod, totalPaid: 0, count: 0 };
    }
    methodMap[rawMethod].totalPaid += inDisplay;
    methodMap[rawMethod].count += 1;
  }

  return Object.values(methodMap)
    .map((item) => ({
      ...item,
      totalPaid: fromCents(toCents(item.totalPaid))
    }))
    .sort((a, b) => b.totalPaid - a.totalPaid);
}

/**
 * Build mathematical summary strings for formula explanation tooltip.
 */
export function buildNetFormula(balance = {}, displayCurrency = DEFAULT_CURRENCY) {
  const paid = balance.paid || 0;
  const share = balance.owed || 0;
  const sent = balance.settlementsPaid || 0;
  const received = balance.settlementsReceived || 0;
  const net = balance.net || 0;

  return {
    paid: formatCurrency(paid, displayCurrency),
    share: formatCurrency(share, displayCurrency),
    sent: formatCurrency(sent, displayCurrency),
    received: formatCurrency(received, displayCurrency),
    net: (net > 0 ? '+' : '') + formatCurrency(net, displayCurrency),
    isPositive: net > 0.01,
    isNegative: net < -0.01,
    isZero: Math.abs(net) <= 0.01
  };
}

/**
 * RFC 4180 CSV escape helper.
 */
function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Determine whether an expense occurred on-trip or was prepaid before departure.
 * Matches both "Trip Expense -" and "Tip Expense -" prefixes with zero schema changes.
 */
const ON_TRIP_PREFIX_RE = /^(?:trip|tip)\s+expense\s*[-:]\s*/i;

export function getExpenseTiming(expense) {
  if (!expense) return 'prepaid';
  if (expense.expense_timing === 'on_trip') return 'on_trip';
  const desc = String(expense.description || '').trim();
  if (ON_TRIP_PREFIX_RE.test(desc)) return 'on_trip';
  return 'prepaid';
}

export function getCleanExpenseTitle(description = '') {
  const raw = String(description || '').trim();
  if (!ON_TRIP_PREFIX_RE.test(raw)) return raw;
  return raw.replace(ON_TRIP_PREFIX_RE, '').trim() || raw;
}

/**
 * Build and trigger download of an RFC 4180 CSV (UTF-8 BOM for Excel) of ledger expenses.
 */
export function exportLedgerCsv(expenses = [], displayCurrency = DEFAULT_CURRENCY, customRates = {}, filename = 'wayfinder-expenses.csv') {
  const headers = [
    'Date',
    'Timing',
    'Description',
    'Category',
    'Paid By',
    'Original Amount',
    'Original Currency',
    `Converted (${displayCurrency})`,
    'USD Locked',
    'FX Rate',
    'FX Date',
    'FX Source',
    'Site / Vendor',
    'Payment Method',
    'Splits Summary',
    'Notes'
  ];

  const rows = expenses.map((e) => {
    const cur = String(e.currency_original || DEFAULT_CURRENCY).toUpperCase();
    const amt = Number(e.amount_original || 0);
    const converted = convertCurrency(amt, cur, displayCurrency, customRates);
    const splitSummary = (e.splits || [])
      .map((s) => `${s.user_name || 'Member'}: ${Number(s.amount_owed || 0).toFixed(2)} ${cur}${s.is_settled ? ' (Settled)' : ''}`)
      .join(' | ');
    const timingLabel = getExpenseTiming(e) === 'on_trip' ? 'On-Trip' : 'Prepaid';
    return [
      e.created_at ? String(e.created_at).slice(0, 10) : '',
      timingLabel,
      getCleanExpenseTitle(e.description || ''),
      e.category || 'other',
      e.paid_by_name || '',
      amt.toFixed(2),
      cur,
      converted.toFixed(2),
      e.amount_usd != null ? Number(e.amount_usd).toFixed(2) : '',
      e.exchange_rate != null ? Number(e.exchange_rate).toFixed(4) : '',
      e.exchange_rate_date || '',
      e.exchange_rate_source || '',
      e.purchase_site || '',
      e.payment_method || '',
      splitSummary,
      e.notes || ''
    ].map(csvEscape).join(',');
  });

  const csvContent = '\uFEFF' + [headers.map(csvEscape).join(','), ...rows].join('\r\n');
  if (typeof document === 'undefined' || typeof Blob === 'undefined') return csvContent;

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return csvContent;
}
