import React from 'react';
import { RefreshCw, Loader2, AlertCircle, ClipboardCheck, ArrowRight } from 'lucide-react';
import { CompletenessBreakdownCard } from '../comps/CompletenessBreakdownCard';

export function EditTabReadiness({
  completeness,
  descriptionSync = null,
  loading = false,
  error = '',
  highlightDeductionCodes = [],
  onFixDeduction,
  onSwitchTab,
  onRefreshCompleteness
}) {
  const storageEnabled = completeness?.ops_checklist?.storage_location_enabled !== false;
  const storageMissing = storageEnabled && completeness?.ops_checklist && !completeness.ops_checklist.storage_location_set;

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
