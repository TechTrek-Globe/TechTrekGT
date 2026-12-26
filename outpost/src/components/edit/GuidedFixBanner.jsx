import React from 'react';
import { Wrench, ArrowLeft, X } from 'lucide-react';

export function GuidedFixBanner({
  guide,
  anchorId,
  onDismiss,
  onBackToReadiness,
  actionButton = null
}) {
  if (!guide || !anchorId || guide.anchorId !== anchorId) return null;

  return (
    <div
      role="status"
      data-guided-fix-banner={anchorId}
      className="rounded-xl bg-amber-500/15 border border-amber-400/50 text-amber-100 px-3 py-2.5 flex flex-wrap items-start justify-between gap-2.5 shadow-md shadow-amber-500/10"
    >
      <div className="flex items-start gap-2 min-w-0 flex-1">
        <Wrench className="w-4 h-4 text-amber-300 mt-0.5 shrink-0" />
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {guide.points != null && (
              <span className="px-1.5 py-0.5 rounded bg-amber-500/25 border border-amber-400/40 text-[10px] font-mono font-bold text-amber-200">
                -{guide.points} pts
              </span>
            )}
            <span className="text-xs font-bold text-amber-200">
              {guide.title || 'Guided Fix'}
            </span>
          </div>
          <p className="text-[11px] text-amber-100/90 leading-snug break-words">
            {guide.message || guide.instructions}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        {actionButton}
        {onBackToReadiness && (
          <button
            type="button"
            onClick={onBackToReadiness}
            className="px-2 py-1 rounded-lg text-[10.5px] font-semibold bg-slate-900/80 hover:bg-slate-800 text-slate-200 border border-slate-700 inline-flex items-center gap-1 cursor-pointer"
          >
            <ArrowLeft className="w-3 h-3" />
            <span>Back to Readiness</span>
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss fix banner"
            className="p-1 rounded-lg text-amber-200/80 hover:text-white hover:bg-amber-500/20 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
}
