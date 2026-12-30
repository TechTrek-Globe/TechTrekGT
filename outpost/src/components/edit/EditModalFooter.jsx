import React from 'react';
import { Save, Loader2, CheckCircle2, AlertCircle, Eye, ArrowUpRight } from 'lucide-react';

export function EditModalFooter({
  isDirty,
  saving,
  saveSuccess,
  error,
  success,
  onClose,
  listingFooterActions = null
}) {
  const showListingFooter = Boolean(listingFooterActions);
  return (
    <div className="border-t border-slate-800 bg-slate-950/95 backdrop-blur-md px-3 py-2 sm:px-4 sm:py-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] flex flex-wrap items-center justify-between gap-2 flex-shrink-0">
      {/* Left side actions */}
      <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="px-3 sm:px-4 min-h-[36px] py-1.5 text-xs font-semibold text-slate-300 hover:text-white bg-slate-900 hover:bg-slate-800 border border-slate-700/80 rounded-xl transition-colors disabled:opacity-50 cursor-pointer"
        >
          Cancel
        </button>
      </div>

      {/* Center status / dirty warning indicator */}
      <div className="flex-1 text-center px-1 min-w-0 order-last sm:order-none w-full sm:w-auto mt-0.5 sm:mt-0">
        {error ? (
          <div className="text-xs text-red-400 flex items-center justify-center gap-1.5 truncate">
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="truncate">{error}</span>
          </div>
        ) : success ? (
          <div className="text-xs text-emerald-400 flex items-center justify-center gap-1.5 truncate">
            <CheckCircle2 className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="truncate">{success}</span>
          </div>
        ) : isDirty ? (
          <div className="text-[11px] text-amber-400/80 flex items-center justify-center gap-1">
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
            <span>Unsaved edits in Outpost (not pushed to eBay)</span>
          </div>
        ) : showListingFooter ? (
          <span className="text-[11px] text-slate-400 hidden sm:inline">
            $0.00 to check. Nothing changes on eBay until you confirm.
          </span>
        ) : (
          <span className="text-[11px] text-slate-400 hidden sm:inline">
            Save final to Outpost writes your edits to Outpost only. It never changes live eBay listings.
          </span>
        )}
      </div>

      {/* Right side Save / Listing actions */}
      <div className="flex flex-col items-end gap-0.5 flex-shrink-0">
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <button
            type="submit"
            form="edit-item-form"
            disabled={saving}
            data-testid="single-save-to-outpost-btn"
            title="Saves edits to Outpost database only. Does not push to eBay."
            className={`px-3 sm:px-4 min-h-[36px] py-1.5 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 shadow-lg disabled:opacity-50 cursor-pointer whitespace-nowrap ${
              saveSuccess
                ? 'bg-emerald-500 text-slate-950 shadow-emerald-500/20'
                : showListingFooter
                  ? 'bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950 border border-amber-400/60 shadow-amber-500/20 active:scale-95'
            }`}
          >
            {saving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Saving...</span>
              </>
            ) : saveSuccess ? (
              <>
                <CheckCircle2 className="w-4 h-4" />
                <span>Saved!</span>
              </>
            ) : (
              <>
                <Save className="w-4 h-4" />
                <span>Save final to Outpost</span>
              </>
            )}
          </button>

          {showListingFooter && (
            <>
              <button
                type="button"
                disabled={saving || Boolean(listingFooterActions.previewDisabled)}
                onClick={listingFooterActions.onPreviewFullDiff}
                data-testid="listing-preview-full-diff-btn"
                title="$0.00 to check. Opens a read-only full diff preview before any live write."
                className="px-3 min-h-[36px] py-1.5 text-xs font-semibold rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/40 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Preview full diff</span>
              </button>
              <button
                type="button"
                disabled={saving || Boolean(listingFooterActions.pushDisabled)}
                onClick={listingFooterActions.onPushFinalToEbay}
                data-testid="single-push-to-ebay-btn"
                title="$0.00 to check. Always opens a preview confirmation before changing eBay."
                className="px-3 sm:px-4 min-h-[36px] py-1.5 text-xs font-bold rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 border border-amber-400/60 shadow-lg shadow-amber-500/20 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {listingFooterActions.pushBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ArrowUpRight className="w-3.5 h-3.5" />
                )}
                <span>{listingFooterActions.pushLabel || 'Push final to eBay'}</span>
              </button>
            </>
          )}
        </div>
        <span className="text-[10px] text-slate-400 sm:hidden">
          {showListingFooter ? '$0.00 to check before any eBay push.' : 'Saves to Outpost only (no eBay push).'}
        </span>
      </div>
    </div>
  );
}
