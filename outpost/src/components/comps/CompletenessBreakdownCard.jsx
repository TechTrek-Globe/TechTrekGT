import React from 'react';
import { ClipboardCheck, ArrowRight, CheckCircle2, Circle } from 'lucide-react';

const GRADE_STYLES = {
  Excellent: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  Good: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
  'Needs Work': 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  Poor: 'bg-red-500/15 text-red-300 border-red-500/30'
};

export function CompletenessBreakdownCard({
  completeness,
  descriptionSync = null,
  onSwitchTab,
  onFixDeduction,
  highlightDeductionCodes = [],
  showAllDeductions = true
}) {
  if (!completeness) return null;
  const gradeCls = GRADE_STYLES[completeness.grade] || GRADE_STYLES.Poor;
  const categories = Array.isArray(completeness.categories) ? completeness.categories : [];
  const highlightSet = new Set(
    Array.isArray(highlightDeductionCodes)
      ? highlightDeductionCodes.map(c => String(c || '').trim()).filter(Boolean)
      : []
  );

  const rawDeductions = categories.flatMap(c => c.deductions || []);
  const excludedNote = completeness.excluded_note || (
    completeness.settings?.track_shipping_package === false
      ? 'Excludes shipping/package fields (weight, dimensions, outbound estimate) and storage location.'
      : 'Excludes storage location (tracked in Ops checklist).'
  );
  const sortedDeductions = [...rawDeductions].sort((a, b) => {
    const aHit = highlightSet.has(a.code) ? 1 : 0;
    const bHit = highlightSet.has(b.code) ? 1 : 0;
    if (aHit !== bHit) return bHit - aHit;
    return (Number(b.points) || 0) - (Number(a.points) || 0);
  });
  const visibleDeductions = showAllDeductions ? sortedDeductions : sortedDeductions.slice(0, 6);
  const canFix = Boolean(onFixDeduction || onSwitchTab);

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-700/70 p-3.5 sm:p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ClipboardCheck className="w-4 h-4 text-cyan-400 shrink-0" />
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            {completeness.score_label || 'Listing completeness'}
          </h4>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="text-base font-mono font-bold text-slate-100"
            title={
              completeness.max_raw_points && completeness.max_raw_points < 100
                ? `Normalized to 100 from ${completeness.max_raw_points} active points`
                : undefined
            }
          >
            {completeness.score}/100
          </span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${gradeCls}`}>
            {completeness.grade}
          </span>
        </div>
      </div>

      {excludedNote && (
        <p
          data-testid="completeness-excluded-note"
          className="text-[11px] text-slate-400 bg-slate-950/60 border border-slate-800/80 rounded-lg px-2.5 py-1.5"
        >
          <strong className="text-slate-300">Scope:</strong> {excludedNote}
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {categories.map((cat) => {
          const pct = cat.max > 0 ? Math.round((cat.earned / cat.max) * 100) : 0;
          const barCls = pct === 100 ? 'bg-emerald-400' : pct >= 60 ? 'bg-amber-400' : 'bg-red-400';
          return (
            <div key={cat.key} className="p-2 rounded-lg bg-slate-950/60 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-slate-300 font-medium flex flex-wrap items-center gap-1.5 min-w-0">
                  <span>{cat.label}</span>
                  {cat.not_applicable ? <span className="text-slate-500">(N/A)</span> : null}
                  {cat.meta?.auth_mode === 'non_numbered_coa' ? (
                    <span className="text-cyan-400/90 text-[10px]">(Paper COA)</span>
                  ) : null}
                  {cat.key === 'description' && descriptionSync?.status === 'differs' ? (
                    <span className="px-1.5 py-0 rounded bg-amber-500/15 text-amber-200 border border-amber-500/35 text-[9.5px] font-semibold">
                      Differs from eBay
                    </span>
                  ) : null}
                  {cat.key === 'description' && descriptionSync?.status === 'in_sync' ? (
                    <span className="px-1.5 py-0 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[9.5px] font-semibold">
                      In sync
                    </span>
                  ) : null}
                </span>
                <span className="font-mono font-semibold text-slate-200 shrink-0">{cat.earned}/{cat.max}</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                <div className={`h-full rounded-full ${barCls}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>

      {visibleDeductions.length > 0 && (
        <div className="space-y-1.5 pt-1">
          <div className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
            Actionable Fixes ({sortedDeductions.length})
          </div>
          {visibleDeductions.map((d, idx) => {
            const isHighlighted = highlightSet.has(d.code);
            return (
              <div
                key={`${d.code}-${idx}`}
                data-deduction-code={d.code}
                className={`flex items-center justify-between gap-2 text-[11px] px-2.5 py-2 rounded-lg border transition-colors ${
                  isHighlighted
                    ? 'bg-cyan-500/10 border-cyan-400/60 ring-1 ring-cyan-400/40'
                    : 'bg-slate-950/50 border-slate-800/80'
                }`}
              >
                <span className="text-slate-200 min-w-0 flex-1 break-words flex flex-wrap items-center gap-1.5">
                  <strong className="font-mono text-amber-300 shrink-0">-{d.points}</strong>
                  {isHighlighted && (
                    <span className="px-1.5 py-0 rounded bg-cyan-500/20 text-cyan-200 border border-cyan-400/40 text-[9.5px] font-bold uppercase shrink-0">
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
                    className="text-[10.5px] font-bold text-cyan-300 hover:text-cyan-200 flex items-center gap-0.5 shrink-0 cursor-pointer px-2 py-0.5 rounded hover:bg-cyan-500/10"
                  >
                    Fix <ArrowRight className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] pt-1 border-t border-slate-800/80 text-slate-400">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {completeness.ops_checklist?.storage_location_enabled !== false && (
            <span className="flex items-center gap-1.5">
              {completeness.ops_checklist?.storage_location_set
                ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                : <Circle className="w-3.5 h-3.5 text-slate-600" />}
              Ops checklist (unscored): storage {completeness.ops_checklist?.storage_location_set ? 'set' : 'missing'}
            </span>
          )}
          {completeness.ops_checklist?.photo_health_status && (
            <span className="flex items-center gap-1">
              {completeness.ops_checklist.photo_health_passed
                ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                : <Circle className="w-3.5 h-3.5 text-amber-400" />}
              Photo health: {completeness.ops_checklist.photo_health_status}
            </span>
          )}
          {completeness.ops_checklist?.photo_visual_status && (
            <span className="flex items-center gap-1">
              {completeness.ops_checklist.photo_visual_verified
                ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                : <Circle className="w-3.5 h-3.5 text-slate-500" />}
              Visual review: {completeness.ops_checklist.photo_visual_status.replace(/_/g, ' ')}
            </span>
          )}
        </div>
        <span className="text-[10px] text-slate-500">
          Photos: {completeness.photo_count} ({completeness.photo_source})
        </span>
      </div>
    </div>
  );
}
