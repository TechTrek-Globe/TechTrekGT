import React, { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { STATUS_META } from '../../utils/constants';
import { fmtCurrency, formatPercent } from '../../utils/formulaPreview';
import { computeItemSummaryMetrics } from '../../utils/itemSummaryMetrics';
import { selectItemReadiness } from '../../utils/canonicalMetrics';
import { PLAIN_ENGLISH_LABELS, PLAIN_ENGLISH_TOOLTIPS } from '../../utils/plainEnglishCopy';
import { MarginHealthBadge } from '../inventory/MarginHealthBadge';

const TONE_CLASSES = {
  emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25',
  cyan: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/35 hover:bg-cyan-500/25',
  amber: 'bg-amber-500/15 text-amber-300 border-amber-500/35 hover:bg-amber-500/25',
  rose: 'bg-rose-500/15 text-rose-300 border-rose-500/35 hover:bg-rose-500/25',
  slate: 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
};

export function EditModalSummaryBar({
  form,
  item,
  sale,
  reconciliation,
  livePricing,
  completeness = null,
  canonicalReadiness = null,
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
  const readiness = canonicalReadiness || selectItemReadiness({
    completeness,
    item,
    form,
    syncSettings,
    isSold
  });

  const displayNet = isSold ? actualNetProfit : (effectiveLiveFees?.netProfit ?? 0);
  const displayMargin = isSold ? actualMarginPct : effectiveLiveFees?.marginPct;
  const netCls = displayNet >= 0 ? 'text-emerald-300' : 'text-rose-300';
  const floorTitle = floorSpread != null
    ? (floorSpread >= 0 ? `+${fmtCurrency(floorSpread)} buffer above break-even. ${PLAIN_ENGLISH_TOOLTIPS.breakEvenFloor}` : `-${fmtCurrency(Math.abs(floorSpread))} below break-even. ${PLAIN_ENGLISH_TOOLTIPS.breakEvenFloor}`)
    : PLAIN_ENGLISH_TOOLTIPS.breakEvenFloor;

  const pillCls = TONE_CLASSES[readiness.tone] || TONE_CLASSES.slate;
  const unifiedReadinessPill = !isSold && readiness.score !== null ? (
    <div className="relative group/ready inline-block flex-shrink-0">
      <button
        type="button"
        data-testid="canonical-readiness-pill"
        onClick={() => onSelectReadiness?.()}
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[10.5px] font-mono font-bold border cursor-pointer whitespace-nowrap transition-colors ${pillCls}`}
        aria-label={`Listing readiness: ${readiness.verdict}, ${readiness.summaryPill}`}
      >
        <span>{readiness.summaryPill}</span>
        {readiness.verdict !== 'Ready' && (
          <span className="font-sans font-semibold opacity-90">{readiness.verdict}</span>
        )}
      </button>
      <div className="hidden group-hover/ready:block group-focus-within/ready:block absolute left-0 top-full mt-1.5 z-50 w-72 p-2.5 rounded-xl bg-slate-950/95 border border-slate-700/80 shadow-2xl text-[11px] space-y-1.5">
        <div className="font-bold text-slate-200 border-b border-slate-800 pb-1 flex items-center justify-between gap-2">
          <span>{readiness.verdict} ({readiness.passedChecks}/{readiness.totalChecks} checks)</span>
          <span className="font-mono text-amber-300">{readiness.score}/100</span>
        </div>
        {readiness.deductions.length > 0 ? (
          readiness.deductions.slice(0, 6).map((d, idx) => (
            <div key={`${d.code}-${idx}`} className="flex items-start gap-1.5 text-slate-200">
              <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 mt-1.5 ${d.severity === 'blocker' ? 'bg-rose-400' : 'bg-amber-400'}`} />
              <span>{d.message}</span>
            </div>
          ))
        ) : (
          <div className="flex items-center gap-1.5 text-emerald-300">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 flex-shrink-0" />
            <span>All readiness checks passed.</span>
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <div
      data-testid="edit-modal-summary-bar"
      className="border-b border-slate-800 bg-slate-950/75 px-3 sm:px-4 py-1 flex-shrink-0"
    >
      {/* Desktop (>=640px): single slim compact row */}
      <div className="hidden sm:flex items-center justify-between gap-2 min-h-[26px] flex-wrap lg:flex-nowrap min-w-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-shrink-0">
          <span className={`inline-flex items-center px-2 py-0.5 rounded text-[10.5px] font-semibold border whitespace-nowrap ${statusMeta.bg} ${statusMeta.border} ${statusMeta.color}`}>
            {form?.status || 'Available'}
          </span>
          {unifiedReadinessPill}
        </div>

        <div className="flex items-center gap-1.5 min-w-0 flex-wrap lg:flex-nowrap justify-end">
          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-slate-800 text-[11px] font-mono whitespace-nowrap">
            <span className="text-slate-400 font-sans text-[10px] uppercase">{isSold ? 'Sold' : 'Asking'}</span>
            <span className="text-slate-100 font-bold">
              {isSold ? fmtCurrency(actualGross) : (sellPrice > 0 ? fmtCurrency(sellPrice) : '--')}
            </span>
          </div>

          <div
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-blue-500/20 text-[11px] font-mono whitespace-nowrap"
            title={PLAIN_ENGLISH_TOOLTIPS.cogs}
          >
            <span className="text-blue-400 font-sans text-[10px] uppercase">{PLAIN_ENGLISH_LABELS.cogs}</span>
            <span className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</span>
          </div>

          <div
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-cyan-500/20 text-[11px] font-mono whitespace-nowrap"
            title={isSold ? 'Net proceeds after fees and shipping' : floorTitle}
          >
            <span className="text-cyan-400 font-sans text-[10px] uppercase">{isSold ? 'Proceeds' : 'Break-Even'}</span>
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
            {unifiedReadinessPill}
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-blue-500/20 text-[10.5px] font-mono">
              <span className="text-blue-400 font-sans uppercase text-[9.5px]">{PLAIN_ENGLISH_LABELS.cogs}</span>
              <span className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</span>
            </div>
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-900/90 border border-cyan-500/20 text-[10.5px] font-mono">
              <span className="text-cyan-400 font-sans uppercase text-[9.5px]">{isSold ? 'Proceeds' : 'Break-Even'}</span>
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
