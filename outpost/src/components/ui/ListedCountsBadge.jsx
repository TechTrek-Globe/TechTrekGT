import React from 'react';
import { PackageCheck } from 'lucide-react';

/**
 * Shared KPI strip for the canonical listed_counts contract
 * (owner: functions/api/ebay/reconcile-inventory.js getListedCountsBreakdown).
 */
export function ListedCountsBadge({ listedCounts, compact = false, testId = 'listed-counts-parity' }) {
  if (!listedCounts || typeof listedCounts !== 'object') return null;

  const total = Number(listedCounts.listed_total ?? 0);
  const withId = Number(listedCounts.listed_with_ebay_id ?? 0);
  const withoutId = Number(listedCounts.listed_without_ebay_id ?? 0);
  const excluded = Array.isArray(listedCounts.excluded_items) ? listedCounts.excluded_items : [];
  const excludedSummary = excluded
    .map((ex) => {
      const label = ex?.sku || ex?.title || ex?.item_id || 'Unknown';
      return ex?.bundle_parent_id ? `${label} (bundle child)` : label;
    })
    .filter(Boolean)
    .join(', ');

  return (
    <div
      data-testid={testId}
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-slate-700/70 bg-slate-900/70 text-slate-300 ${
        compact ? 'px-2.5 py-1 text-[10.5px]' : 'px-3 py-1.5 text-[11px]'
      }`}
    >
      <PackageCheck className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
      <span className="font-semibold text-slate-200">Listed:</span>
      <span className="font-mono font-bold text-white" data-testid={`${testId}-total`}>{total}</span>
      <span className="text-slate-500">|</span>
      <span>
        With eBay ID:{' '}
        <strong className="font-mono text-emerald-300" data-testid={`${testId}-with-id`}>{withId}</strong>
      </span>
      <span className="text-slate-500">|</span>
      <span>
        Without eBay ID:{' '}
        <strong className={`font-mono ${withoutId > 0 ? 'text-amber-300' : 'text-slate-300'}`} data-testid={`${testId}-without-id`}>
          {withoutId}
        </strong>
        {excludedSummary ? (
          <span className="text-amber-200/90 ml-1" data-testid={`${testId}-excluded`}>
            ({excludedSummary})
          </span>
        ) : null}
      </span>
    </div>
  );
}
