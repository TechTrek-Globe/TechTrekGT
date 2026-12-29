import React, { useMemo } from 'react';
import { RefreshCw, Loader2, AlertCircle, ClipboardCheck, ArrowRight, CheckCircle2, AlertTriangle, ShieldCheck, Lock } from 'lucide-react';
import { CompletenessBreakdownCard } from '../comps/CompletenessBreakdownCard';
import { evaluateCategoryChecklist } from '../../utils/categoryChecklist';

export function EditTabReadiness({
  item = null,
  form = null,
  aspectDefs = [],
  aspectsLoading = false,
  categoryConditions = null,
  capabilityFlags = null,
  completeness,
  descriptionSync = null,
  loading = false,
  error = '',
  highlightDeductionCodes = [],
  onFixDeduction,
  onJumpToField = null,
  onSwitchTab,
  onRefreshCompleteness
}) {
  const storageEnabled = completeness?.ops_checklist?.storage_location_enabled !== false;
  const storageMissing = storageEnabled && completeness?.ops_checklist && !completeness.ops_checklist.storage_location_set;
  const isSold = form?.status === 'Sold' || item?.status === 'Sold';

  const checklist = useMemo(
    () => (isSold || (!form && !item)
      ? null
      : evaluateCategoryChecklist({ item, form, aspectDefs, categoryConditions, capabilityFlags })),
    [isSold, item, form, aspectDefs, categoryConditions, capabilityFlags]
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-slate-900/70 border border-slate-800">
        <div className="flex items-center gap-2 min-w-0">
          <ClipboardCheck className="w-4 h-4 text-cyan-400 shrink-0" />
          <div className="min-w-0">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-100">
              Listing Readiness &amp; Guided Fixes
            </h3>
            <p className="text-[11px] text-slate-400">
              Click Fix on any deduction to jump straight to the field, highlight it, and view instructions.
            </p>
          </div>
        </div>
        {onRefreshCompleteness && (
          <button
            type="button"
            onClick={onRefreshCompleteness}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" /> : <RefreshCw className="w-3.5 h-3.5" />}
            <span>Refresh Score</span>
          </button>
        )}
      </div>

      {checklist && (
        <section
          data-testid="category-metadata-checklist"
          className="p-3.5 rounded-xl bg-slate-900/75 border border-slate-800 space-y-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-amber-300">
                  Category Specifics Checklist
                </h4>
                {checklist.isBatsCategory && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                    Bats
                  </span>
                )}
                {checklist.actionCount > 0 ? (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-amber-200 border border-slate-700">
                    {checklist.actionCount} to review
                  </span>
                ) : checklist.items.length > 0 ? (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                    All checked
                  </span>
                ) : null}
              </div>
              <p className="text-[11px] text-slate-300" data-testid="category-checklist-owner-header">
                {checklist.header.line}
              </p>
            </div>
            {aspectsLoading && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 shrink-0">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
                Loading details...
              </span>
            )}
          </div>

          <div
            data-testid="condition-policy-note"
            className={`px-3 py-2 rounded-lg border text-xs flex flex-wrap items-center gap-2 ${
              checklist.conditionPolicy.tone === 'emerald'
                ? 'bg-emerald-950/35 border-emerald-500/30 text-emerald-200'
                : checklist.conditionPolicy.tone === 'cyan'
                  ? 'bg-cyan-950/35 border-cyan-500/30 text-cyan-200'
                  : 'bg-slate-950/60 border-slate-800 text-slate-300'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="font-semibold">{checklist.conditionPolicy.label}:</span>
            <span className="text-slate-300">{checklist.conditionPolicy.note}</span>
          </div>

          {checklist.items.length > 0 ? (
            <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/50 overflow-hidden">
              {checklist.items.map(entry => {
                const isDone = entry.status === 'complete';
                const isReview = entry.status === 'needs_review';
                return (
                  <div
                    key={entry.id}
                    data-testid={`checklist-row-${entry.id}`}
                    className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex items-start gap-2 min-w-0 flex-1">
                      {isDone ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                          entry.priority === 'required' || isReview ? 'text-amber-400' : 'text-cyan-400'
                        }`} />
                      )}
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={isDone ? 'text-slate-300 font-medium' : 'text-slate-100 font-semibold'}>
                            {entry.label}
                          </span>
                          <span className={`px-1.5 py-0.5 rounded text-[9.5px] font-bold uppercase border ${
                            isDone
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                              : isReview
                                ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                : entry.priority === 'required'
                                  ? 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                                  : 'bg-cyan-500/10 text-cyan-300 border-cyan-500/30'
                          }`}>
                            {isDone ? 'Ready' : (isReview ? 'Check option' : (entry.priority === 'required' ? 'Required' : 'Recommended'))}
                          </span>
                        </div>
                        {entry.currentValue && (
                          <p className="text-[11px] text-slate-400 truncate">
                            {entry.currentValue}
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid={`checklist-jump-${entry.id}`}
                      onClick={() => (onJumpToField ? onJumpToField(entry) : onSwitchTab?.('listing'))}
                      className="text-[11px] font-bold text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 cursor-pointer shrink-0 px-2 py-1 rounded-md hover:bg-slate-800/80"
                    >
                      <span>{isDone ? 'View' : 'Jump'}</span>
                      <ArrowRight className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] text-slate-400">{checklist.emptyNote}</p>
          )}

          <div
            data-testid="capability-status-rows"
            className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1"
          >
            {checklist.capabilityRows.map(row => (
              <div
                key={row.key}
                data-testid={`capability-row-${row.key}`}
                className="px-2.5 py-2 rounded-lg bg-slate-950/60 border border-slate-800 flex items-center justify-between gap-2 text-[11px]"
              >
                <span className="font-semibold text-slate-200 flex items-center gap-1.5 min-w-0">
                  {row.ready ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : (
                    <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                  )}
                  <span className="truncate">{row.label}</span>
                </span>
                <span className={`shrink-0 ${row.ready ? 'text-emerald-300' : 'text-slate-400'}`}>
                  {row.statusText}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      {error && (
        <div role="alert" className="p-3 rounded-xl bg-red-950/40 border border-red-500/40 text-red-200 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !completeness ? (
        <div className="flex items-center justify-center p-10 text-slate-300 text-xs gap-2 rounded-xl bg-slate-900/60 border border-slate-800">
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          <span>Loading listing completeness score...</span>
        </div>
      ) : completeness ? (
        <>
          <CompletenessBreakdownCard
            completeness={completeness}
            descriptionSync={descriptionSync}
            onSwitchTab={onSwitchTab}
            onFixDeduction={onFixDeduction}
            highlightDeductionCodes={highlightDeductionCodes}
            showAllDeductions={true}
          />

          {storageMissing && onFixDeduction && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-slate-900/60 border border-slate-800 text-xs">
              <span className="text-slate-300">
                Ops checklist (unscored): <strong className="text-amber-300">Storage location is missing</strong>.
              </span>
              <button
                type="button"
                onClick={() => onFixDeduction({
                  code: 'storage_location',
                  message: 'Assign a storage bin or rack location for quick fulfillment.'
                })}
                className="text-[11px] font-bold text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 cursor-pointer shrink-0"
              >
                Fix <ArrowRight className="w-3 h-3" />
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="p-8 rounded-xl bg-slate-900/50 border border-slate-800 text-center text-xs text-slate-400">
          Save this item to generate a completeness score and actionable fix list.
        </div>
      )}
    </div>
  );
}
