import React, { useMemo } from 'react';
import { TrendingUp, Download, Printer, Receipt } from 'lucide-react';
import { formatCurrency, convertCurrencyRaw, getExpenseTiming, DEFAULT_CURRENCY } from '../../utils/expenseLedger';

const CATEGORY_LABELS = {
  flight: 'Flights',
  lodging: 'Hotels',
  transit: 'Rail/Trans',
  activity: 'Activities',
  dining: 'Dining',
  market: 'Markets',
  other: 'Other'
};

const CATEGORY_BAR_COLORS = {
  flight: 'bg-sky-400',
  lodging: 'bg-emerald-400',
  transit: 'bg-amber-400',
  activity: 'bg-violet-400',
  dining: 'bg-orange-400',
  market: 'bg-purple-400',
  other: 'bg-slate-400'
};

function normalizeCat(cat) {
  const c = String(cat || 'other').toLowerCase();
  if (c === 'hotel') return 'lodging';
  if (c === 'train' || c === 'rail') return 'transit';
  if (c === 'restaurant') return 'dining';
  if (c === 'excursion' || c === 'tour') return 'activity';
  return CATEGORY_LABELS[c] ? c : 'other';
}

export function LedgerInsightsStrip({
  expenses = [],
  displayCurrency = 'USD',
  plnPerUnit = {},
  totalExpeditionInDisplay = 0,
  tripDays = 10,
  onExportCsv,
  onPrint
}) {
  const { categoryRows, avgPerDay, prepaidTotal, onTripTotal, onTripAvgPerDay, prepaidCount, onTripCount } = useMemo(() => {
    const byCat = {};
    for (const key of Object.keys(CATEGORY_LABELS)) byCat[key] = 0;
    let pTotal = 0;
    let tTotal = 0;
    let pCount = 0;
    let tCount = 0;

    for (const exp of expenses) {
      const cur = exp.currency_original || DEFAULT_CURRENCY;
      const amt = convertCurrencyRaw(Number(exp.amount_original || 0), cur, displayCurrency, plnPerUnit);
      const cat = normalizeCat(exp.category);
      byCat[cat] = (byCat[cat] || 0) + amt;

      if (getExpenseTiming(exp) === 'on_trip') {
        tTotal += amt;
        tCount += 1;
      } else {
        pTotal += amt;
        pCount += 1;
      }
    }

    const rows = Object.entries(byCat)
      .map(([key, val]) => ({
        key,
        label: CATEGORY_LABELS[key],
        color: CATEGORY_BAR_COLORS[key] || 'bg-slate-400',
        amount: Math.round(val * 100) / 100,
        pct: totalExpeditionInDisplay > 0 ? Math.round((val / totalExpeditionInDisplay) * 1000) / 10 : 0
      }))
      .filter((r) => r.amount > 0)
      .sort((a, b) => b.amount - a.amount);

    const avg = tripDays > 0 ? Math.round((totalExpeditionInDisplay / tripDays) * 100) / 100 : 0;
    const tAvg = tripDays > 0 ? Math.round((tTotal / tripDays) * 100) / 100 : 0;
    return {
      categoryRows: rows,
      avgPerDay: avg,
      prepaidTotal: Math.round(pTotal * 100) / 100,
      onTripTotal: Math.round(tTotal * 100) / 100,
      onTripAvgPerDay: tAvg,
      prepaidCount: pCount,
      onTripCount: tCount
    };
  }, [expenses, displayCurrency, plnPerUnit, totalExpeditionInDisplay, tripDays]);

  if (!expenses.length) return null;

  return (
    <div className="p-4 sm:p-5 rounded-2xl glass-panel border border-white/10 bg-slate-900/75 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center space-x-2">
          <div className="p-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300">
            <TrendingUp className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-white">Trip Burn Rate &amp; Category Insights</h3>
            <p className="text-[11px] text-slate-400">
              {onTripCount > 0
                ? `On-trip avg ${formatCurrency(onTripAvgPerDay, displayCurrency)} / day (${formatCurrency(avgPerDay, displayCurrency)} total avg across ${tripDays} days)`
                : `Avg ${formatCurrency(avgPerDay, displayCurrency)} / day across ${tripDays} trip days`}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 print:hidden">
          {onExportCsv && (
            <button
              type="button"
              onClick={onExportCsv}
              className="px-3 py-1.5 min-h-[36px] rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 text-xs font-bold flex items-center space-x-1.5 transition-colors cursor-pointer"
              title="Download RFC 4180 CSV spreadsheet"
            >
              <Download className="w-3.5 h-3.5 text-emerald-400" />
              <span>CSV</span>
            </button>
          )}
          {onPrint && (
            <button
              type="button"
              onClick={onPrint}
              className="px-3 py-1.5 min-h-[36px] rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-slate-200 text-xs font-bold flex items-center space-x-1.5 transition-colors cursor-pointer"
              title="Print clean ledger summary"
            >
              <Printer className="w-3.5 h-3.5 text-sky-400" />
              <span className="hidden sm:inline">Print</span>
            </button>
          )}
        </div>
      </div>

      {/* Prepaid vs On-Trip Split Summary */}
      {(prepaidCount > 0 || onTripCount > 0) && (
        <div className="p-3 rounded-xl bg-slate-950/75 border border-white/5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center space-x-2">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-indigo-400" />
              <span className="font-bold text-indigo-200">Prepaid</span>
              <span className="font-mono text-white">{formatCurrency(prepaidTotal, displayCurrency)}</span>
              <span className="text-slate-400 text-[11px]">
                ({prepaidCount} {prepaidCount === 1 ? 'item' : 'items'}, {totalExpeditionInDisplay > 0 ? Math.round((prepaidTotal / totalExpeditionInDisplay) * 100) : 0}%)
              </span>
            </div>
            <div className="flex items-center space-x-2">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-teal-400" />
              <span className="font-bold text-teal-200">On-Trip</span>
              <span className="font-mono text-white">{formatCurrency(onTripTotal, displayCurrency)}</span>
              <span className="text-slate-400 text-[11px]">
                ({onTripCount} {onTripCount === 1 ? 'item' : 'items'}, {totalExpeditionInDisplay > 0 ? Math.round((onTripTotal / totalExpeditionInDisplay) * 100) : 0}%)
              </span>
            </div>
          </div>
          <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden flex">
            <div
              className="h-full bg-indigo-400 transition-all"
              style={{ width: `${totalExpeditionInDisplay > 0 ? (prepaidTotal / totalExpeditionInDisplay) * 100 : 0}%` }}
            />
            <div
              className="h-full bg-teal-400 transition-all"
              style={{ width: `${totalExpeditionInDisplay > 0 ? (onTripTotal / totalExpeditionInDisplay) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}

      {/* Category Distribution Bars */}
      <div className="p-3 rounded-xl bg-slate-950/75 border border-white/5 space-y-2">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-bold text-slate-300 uppercase tracking-wider flex items-center space-x-1">
            <Receipt className="w-3 h-3 text-amber-400" />
            <span>Category Share</span>
          </span>
          <span className="text-slate-400 font-mono">{formatCurrency(totalExpeditionInDisplay, displayCurrency)}</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2">
          {categoryRows.slice(0, 6).map((cat) => (
            <div key={cat.key} className="space-y-0.5 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-slate-200 font-medium">{cat.label}</span>
                <span className="font-mono text-slate-300">
                  {formatCurrency(cat.amount, displayCurrency)} <span className="text-slate-400">({cat.pct}%)</span>
                </span>
              </div>
              <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                <div className={`h-full rounded-full ${cat.color}`} style={{ width: `${Math.min(100, cat.pct)}%` }} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
