import React from 'react';
import { ClipboardCheck, ArrowRight, CheckCircle2, Circle } from 'lucide-react';
import { selectItemReadiness } from '../../utils/canonicalMetrics';

const VERDICT_STYLES = {
  emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
  cyan: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/35',
  amber: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
  rose: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
  slate: 'bg-slate-800 text-slate-300 border-slate-700'
};

export function CompletenessBreakdownCard({
  completeness,
  canonicalReadiness = null,
  descriptionSync = null,
  onSwitchTab,
  onFixDeduction,
  highlightDeductionCodes = [],
  showAllDeductions = true,
  headerAction = null
}) {
  if (!completeness) return null;

  const readiness = canonicalReadiness || selectItemReadiness({ completeness });
  const verdictCls = VERDICT_STYLES[readiness.tone] || VERDICT_STYLES.amber;
  const categories = Array.isArray(readiness.categories) ? readiness.categories : [];
  const highlightSet = new Set(
    Array.isArray(highlightDeductionCodes)
      ? highlightDeductionCodes.map(c => String(c || '').trim()).filter(Boolean)
      : []
  );

  const excludedNote = readiness.excludedNote || completeness.excluded_note || (
    completeness.settings?.track_shipping_package === false
      ? 'Excludes shipping/package fields (weight, dimensions, outbound estimate) and storage location.'
      : 'Excludes storage location (tracked in Ops checklist).'
  );

  const sortedDeductions = [...readiness.deductions].sort((a, b) => {
    const aHit = highlightSet.has(a.code) ? 1 : 0;
    const bHit = highlightSet.has(b.code) ? 1 : 0;
    if (aHit !== bHit) return bHit - aHit;
    const aBlk = a.severity === 'blocker' ? 1 : 0;
    const bBlk = b.severity === 'blocker' ? 1 : 0;
    if (aBlk !== bBlk) return bBlk - aBlk;
    return (Number(b.points) || 0) - (Number(a.points) || 0);
  });
  const visibleDeductions = showAllDeductions ? sortedDeductions : sortedDeductions.slice(0, 6);
  const canFix = Boolean(onFixDeduction || onSwitchTab);

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-700/70 p-3 space-y-2.5" data-testid="readiness-summary-card">
      {/* Unified Readiness Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <ClipboardCheck className="w-4 h-4 text-cyan-400 shrink-0" />
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-100">
            {completeness.score_label || 'Listing Readiness'}
          </h4>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${verdictCls}`} data-testid="readiness-verdict-badge">
            {readiness.verdict}
          </span>
          <span className="text-[11px] font-mono text-slate-400">
            {readiness.passedChecks}/{readiness.totalChecks} checks passed
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className="text-base font-mono font-bold text-slate-100"
            title={
              completeness.max_raw_points && completeness.max_raw_points < 100
                ? `Normalized to 100 from ${completeness.max_raw_points} active points`
                : undefined
            }
          >
            {readiness.score}/100
          </span>
          <span className="text-[11px] text-slate-400 font-semibold">
            {readiness.grade}
          </span>
          {headerAction}
        </div>
      </div>

      {/* Actionable Fixes elevated above category bars */}
      {visibleDeductions.length > 0 && (
        <div className="space-y-1.5" data-testid="readiness-actionable-fixes">
          <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
            Actionable Fixes ({sortedDeductions.length})
          </div>
          {visibleDeductions.map((d, idx) => {
            const isHighlighted = highlightSet.has(d.code);
            const isBlocker = d.severity === 'blocker';
            return (
              <div
                key={`${d.code}-${idx}`}
                data-deduction-code={d.code}
                className={`flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-lg border transition-colors ${
                  isHighlighted
                    ? 'bg-cyan-500/10 border-cyan-400/60 ring-1 ring-cyan-400/40'
                    : 'bg-slate-950/60 border-slate-800/80'
                }`}
              >
                <span className="text-slate-200 min-w-0 flex-1 break-words flex flex-wrap items-center gap-1.5">
                  <strong className="font-mono text-amber-300 shrink-0">-{d.points}</strong>
                  <span className={`px-1.5 py-0 rounded text-[9px] font-bold uppercase border shrink-0 ${
                    isBlocker
                      ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                      : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  }`}>
                    {isBlocker ? 'Required' : 'Recommended'}
                  </span>
                  {isHighlighted && (
                    <span className="px-1.5 py-0 rounded bg-cyan-500/20 text-cyan-200 border border-cyan-400/40 text-[9px] font-bold uppercase shrink-0">
                      From Attention
                    </span>
                  )}
                  <span className="min-w-0">{d.message}</span>
                </span>
                {canFix && (
                  <button
                    type="button"
                    onClick={() => {
                      if (onFixDeduction) onFixDeduction(d);
                      else if (d.fix?.tab && onSwitchTab) onSwitchTab(d.fix.tab);
                    }}
                    className="text-[10.5px] font-bold text-amber-300 hover:text-amber-200 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/35 flex items-center gap-0.5 shrink-0 cursor-pointer px-2 py-0.5 rounded-md"
                  >
                    <span>{readiness.ctaLabel || 'Fix now'}</span>
                    <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Compact 4-column Category Progress Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-1.5">
        {categories.map((cat) => {
          const pct = cat.max > 0 ? Math.round((cat.earned / cat.max) * 100) : 0;
          const barCls = pct === 100 ? 'bg-emerald-400' : pct >= 60 ? 'bg-amber-400' : 'bg-red-400';
          return (
            <div key={cat.key} className="px-2 py-1.5 rounded-lg bg-slate-950/60 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[10.5px]">
                <span className="text-slate-300 font-medium truncate">
                  {cat.label}
                  {cat.not_applicable ? <span className="text-slate-500"> (N/A)</span> : null}
                  {cat.meta?.auth_mode === 'non_numbered_coa' ? (
                    <span className="text-cyan-400/90 text-[10px]"> (Paper COA)</span>
                  ) : null}
                </span>
                <span className="font-mono font-semibold text-slate-200 shrink-0">{cat.earned}/{cat.max}</span>
              </div>
              <div className="h-1 w-full rounded-full bg-slate-800 overflow-hidden">
                <div className={`h-full rounded-full ${barCls}`} style={{ width: `${pct}%` }} />
              </div>
              {cat.key === 'description' && descriptionSync?.status && descriptionSync.status !== 'unknown' && (
                <div className={`text-[9px] font-semibold ${descriptionSync.status === 'differs' ? 'text-amber-300' : 'text-emerald-300'}`}>
                  {descriptionSync.status === 'differs' ? 'Differs from eBay' : 'In sync'}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Compact Scope & Ops Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10.5px] pt-1 border-t border-slate-800/80 text-slate-400">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {excludedNote && (
            <span data-testid="completeness-excluded-note">
              <strong className="text-slate-300">Scope:</strong> {excludedNote}
            </span>
          )}
          {completeness.ops_checklist?.storage_location_enabled !== false && (
            <span className="flex items-center gap-1">
              {completeness.ops_checklist?.storage_location_set
                ? <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                : <Circle className="w-3 h-3 text-slate-600" />}
              Storage {completeness.ops_checklist?.storage_location_set ? 'set' : 'missing'}
            </span>
          )}
          {completeness.ops_checklist?.photo_health_status && (
            <span className="flex items-center gap-1">
              {completeness.ops_checklist.photo_health_passed
                ? <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                : <Circle className="w-3 h-3 text-amber-400" />}
              Photo health: {completeness.ops_checklist.photo_health_status}
            </span>
          )}
        </div>
        <span className="text-[10px] text-slate-500 font-mono">
          Photos: {completeness.photo_count} ({completeness.photo_source})
        </span>
      </div>
    </div>
  );
}
