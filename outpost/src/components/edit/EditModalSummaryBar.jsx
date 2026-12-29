import React, { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { STATUS_META } from '../../utils/constants';
import { computeListingReadiness } from '../../utils/listingReadiness';
import { fmtCurrency, formatPercent } from '../../utils/formulaPreview';
import { computeItemSummaryMetrics } from '../../utils/itemSummaryMetrics';
import { MarginHealthBadge } from '../inventory/MarginHealthBadge';

function getCompletenessChipClass(score) {
  if (score >= 85) return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25';
  if (score >= 60) return 'bg-amber-500/15 text-amber-300 border-amber-500/35 hover:bg-amber-500/25';
  return 'bg-rose-500/15 text-rose-300 border-rose-500/35 hover:bg-rose-500/25';
}

export function EditModalSummaryBar({
  form,
  item,
  sale,
  reconciliation,
  livePricing,
  completeness = null,
  syncSettings = null,
  onSelectReadiness
}) {
  const [mobileExpanded, setMobileExpanded] = useState(false);

  const metrics = computeItemSummaryMetrics({ item, form, sale, reconciliation, livePricing });
  const {
    isSold,
    effectiveLiveFees,
    sellPrice,
    landedCost,
    breakEvenFloor,
    floorSpread,
    actualGross,
    actualNetProceeds,
    actualNetProfit,
    actualMarginPct
  } = metrics;

  const statusMeta = STATUS_META[form?.status] || STATUS_META['Available'];
  const trackShippingPackage = Number(syncSettings?.track_shipping_package ?? 1) !== 0;
  const trackStorageLocation = Number(syncSettings?.track_storage_location ?? 1) !== 0;
  const readiness = !isSold
    ? computeListingReadiness({ ...item, ...form }, { trackShippingPackage, trackStorageLocation })
    : null;
  const completenessScore = !isSold && completeness && Number.isFinite(Number(completeness.score))
    ? Number(completeness.score)
    : null;
  const excludedNote = completeness?.excluded_note || readiness?.excluded_note || '';

  const displayNet = isSold ? actualNetProfit : (effectiveLiveFees?.netProfit ?? 0);
  const displayMargin = isSold ? actualMarginPct : effectiveLiveFees?.marginPct;
  const netCls = displayNet >= 0 ? 'text-emerald-300' : 'text-rose-300';
  const floorTitle = floorSpread != null
    ? (floorSpread >= 0 ? `+${fmtCurrency(floorSpread)} buffer above break-even` : `-${fmtCurrency(Math.abs(floorSpread))} below break-even`)
    : 'Break-even floor price';

  const readyPill = readiness ? (
    <div className="relative group/ready inline-block flex-shrink-0">
      <button
        type="button"
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold border cursor-help whitespace-nowrap ${
          readiness.level === 'ready'
            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
            : readiness.level === 'blocked'
            ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
            : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
        }`}
        aria-label={`Listing readiness ${readiness.score} of ${readiness.maxScore}`}
      >
        {readiness.level === 'ready' ? 'Ready' : readiness.level === 'blocked' ? 'Blocked' : 'Readiness'} {readiness.score}/{readiness.maxScore}
      </button>
      <div className="hidden group-hover/ready:block group-focus-within/ready:block absolute left-0 top-full mt-1.5 z-50 w-64 p-3 rounded-xl bg-slate-950/95 border border-slate-700/80 shadow-2xl text-[11px] space-y-1">
        <div className="font-bold text-slate-200 border-b border-slate-800 pb-1 mb-1 flex items-center justify-between">
          <span>Listing Readiness</span>
          <span className="font-mono text-amber-300">{readiness.score}/{readiness.maxScore}</span>
        </div>
        {readiness.missing.map(msg => (
          <div key={msg} className="flex items-center gap-1.5 text-amber-300">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0" />
            <span>{msg}</span>
          </div>
        ))}
        {readiness.passed.map(msg => (
          <div key={msg} className="flex items-center gap-1.5 text-emerald-400/90">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 flex-shrink-0" />
            <span>{msg}</span>
          </div>
        ))}
      </div>
    </div>
  ) : null;

  const completenessChip = completenessScore !== null ? (
    <button
      type="button"
      onClick={() => onSelectReadiness?.()}
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold border transition-colors cursor-pointer whitespace-nowrap flex-shrink-0 ${getCompletenessChipClass(completenessScore)}`}
      title={`Listing completeness ${completenessScore}/100${excludedNote ? ` (${excludedNote})` : ''}`}
      aria-label={`Listing completeness score ${completenessScore} out of 100${excludedNote ? `. ${excludedNote}` : ''}`}
    >
      <span>{completenessScore}/100</span>
    </button>
  ) : null;

  return (
    <div
      data-testid="edit-modal-summary-bar"
      className="border-b border-slate-800 bg-slate-950/75 px-3 sm:px-6 py-1.5 sm:py-2 flex-shrink-0"
    >
      {/* Desktop (>=640px): single compact row */}
      <div className="hidden sm:flex items-center justify-between gap-2 min-h-[30px] flex-wrap lg:flex-nowrap min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-shrink-0">
          <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold border whitespace-nowrap ${statusMeta.bg} ${statusMeta.border} ${statusMeta.color}`}>
            {form?.status || 'Available'}
          </span>
          {readyPill}
          {completenessChip}
        </div>

        <div className="flex items-center gap-1.5 lg:gap-2 min-w-0 flex-wrap lg:flex-nowrap justify-end">
          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-slate-800 text-[11px] font-mono whitespace-nowrap">
            <span className="text-slate-400 font-sans text-[10px] uppercase">{isSold ? 'Sold' : 'Asking'}</span>
            <span className="text-slate-100 font-bold">
              {isSold ? fmtCurrency(actualGross) : (sellPrice > 0 ? fmtCurrency(sellPrice) : '--')}
            </span>
          </div>

          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-blue-500/20 text-[11px] font-mono whitespace-nowrap">
            <span className="text-blue-400 font-sans text-[10px] uppercase">COGS</span>
            <span className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</span>
          </div>

          <div
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-cyan-500/20 text-[11px] font-mono whitespace-nowrap"
            title={isSold ? 'Net proceeds after fees and shipping' : floorTitle}
          >
            <span className="text-cyan-400 font-sans text-[10px] uppercase">{isSold ? 'Proceeds' : 'Floor'}</span>
            <span className="text-cyan-300 font-bold">
              {isSold ? fmtCurrency(actualNetProceeds) : (breakEvenFloor > 0 ? fmtCurrency(breakEvenFloor) : '--')}
            </span>
          </div>

          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-emerald-500/20 text-[11px] font-mono whitespace-nowrap">
            <span className="text-emerald-400 font-sans text-[10px] uppercase">Net</span>
            <span className={`font-bold ${netCls}`}>
              {displayNet >= 0 ? `+${fmtCurrency(displayNet)}` : fmtCurrency(displayNet)}
            </span>
          </div>

          <div className="flex-shrink-0">
            <MarginHealthBadge marginPct={displayMargin} netProfit={displayNet} />
          </div>
        </div>
      </div>

      {/* Mobile (<640px): compact collapsed row with More toggle */}
      <div className="sm:hidden space-y-1.5 min-w-0">
        <div className="flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 overflow-hidden">
            <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap flex-shrink-0 ${statusMeta.bg} ${statusMeta.border} ${statusMeta.color}`}>
              {form?.status || 'Available'}
            </span>
            <span className="text-[11px] font-mono font-bold text-slate-100 whitespace-nowrap">
              {isSold ? fmtCurrency(actualGross) : (sellPrice > 0 ? fmtCurrency(sellPrice) : '--')}
            </span>
            <span className={`text-[11px] font-mono font-bold whitespace-nowrap ${netCls}`}>
              {displayNet >= 0 ? `+${fmtCurrency(displayNet)}` : fmtCurrency(displayNet)}
            </span>
            <span className="text-[10px] font-mono text-slate-400 whitespace-nowrap">
              {formatPercent(displayMargin, 0)}
            </span>
            {completenessChip}
          </div>

          <button
            type="button"
            onClick={() => setMobileExpanded(v => !v)}
            aria-expanded={mobileExpanded}
            className="inline-flex items-center gap-0.5 px-2 min-h-[36px] rounded-lg bg-slate-900 border border-slate-700/80 text-[10px] font-semibold text-slate-300 flex-shrink-0 cursor-pointer"
          >
            <span>More</span>
            {mobileExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        </div>

        {mobileExpanded && (
          <div className="flex items-center flex-wrap gap-1.5 pt-1 border-t border-slate-800/80">
            {readyPill}
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-blue-500/20 text-[10.5px] font-mono">
              <span className="text-blue-400 font-sans uppercase text-[9.5px]">COGS</span>
              <span className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</span>
            </div>
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-cyan-500/20 text-[10.5px] font-mono">
              <span className="text-cyan-400 font-sans uppercase text-[9.5px]">{isSold ? 'Proceeds' : 'Floor'}</span>
              <span className="text-cyan-300 font-bold">
                {isSold ? fmtCurrency(actualNetProceeds) : (breakEvenFloor > 0 ? fmtCurrency(breakEvenFloor) : '--')}
              </span>
            </div>
            <MarginHealthBadge marginPct={displayMargin} netProfit={displayNet} />
          </div>
        )}
      </div>
    </div>
  );
}
