import React from 'react';
import { Save, Loader2, CheckCircle2, AlertCircle, Sparkles } from 'lucide-react';
import { getEbayPublishAction } from '../../../functions/utils/syncModel.js';

export function EditModalFooter({
  form,
  item,
  isDirty,
  saving,
  saveSuccess,
  error,
  success,
  onClose,
  onOpenCopyModal
}) {
  const isSold = form?.status === 'Sold' || item?.status === 'Sold';
  const publishAction = getEbayPublishAction({ ...item, ...form });
  const showPushCta = !isSold && Boolean(onOpenCopyModal);

  return (
    <div className="border-t border-slate-800 bg-slate-950/95 backdrop-blur-md px-3 py-2.5 sm:px-6 sm:py-3.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] flex flex-wrap items-center justify-between gap-2 flex-shrink-0">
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

        {showPushCta && (
          <button
            type="button"
            onClick={onOpenCopyModal}
            className="inline-flex items-center gap-1.5 px-3 sm:px-4 min-h-[36px] py-1.5 text-xs font-bold text-slate-950 bg-amber-500 hover:bg-amber-400 border border-amber-400/60 rounded-xl shadow-md shadow-amber-500/20 active:scale-95 transition-all cursor-pointer whitespace-nowrap"
            title={`Open Multi-Channel Listing Creator (${publishAction.label})`}
          >
            <Sparkles className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="hidden sm:inline">{publishAction.label}</span>
            <span className="sm:hidden">{publishAction.shortLabel}</span>
          </button>
        )}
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
            <span>You have unsaved changes</span>
          </div>
        ) : (
          <span className="text-[11px] text-slate-500 hidden sm:inline">
            All changes up to date
          </span>
        )}
      </div>

      {/* Right side Save button */}
      <div className="flex items-center gap-2 flex-shrink-0">
        <button
          type="submit"
          form="edit-item-form"
          disabled={saving}
          className={`px-4 sm:px-5 min-h-[36px] py-1.5 text-xs font-bold rounded-xl transition-all flex items-center gap-1.5 shadow-lg disabled:opacity-50 cursor-pointer whitespace-nowrap ${
            saveSuccess
              ? 'bg-emerald-500 text-slate-950 shadow-emerald-500/20'
              : 'bg-slate-800 hover:bg-slate-700 text-white border border-slate-600/80 active:scale-95'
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
              <span className="hidden sm:inline">Save Changes</span>
              <span className="sm:hidden">Save</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}
