import React from 'react';
import {
  ChevronDown,
  ChevronRight,
  CheckCircle2,
  AlertTriangle,
  ArrowUp,
  ArrowDown,
  FileText,
  ArrowDownLeft,
  ArrowUpRight,
  Loader2,
  HelpCircle
} from 'lucide-react';
import { SECTION_STATUS_META } from '../../utils/listingSections';

const STATUS_ICONS = {
  not_compared: HelpCircle,
  in_sync: CheckCircle2,
  differs: AlertTriangle,
  outpost_newer: ArrowUp,
  ebay_newer: ArrowDown,
  draft: FileText,
  omitted_by_ebay_api: HelpCircle
};

/**
 * ListingSectionCard - Compact 3-column section comparison and resolution card
 * shared by EditTabListing (Listing Builder) and SyncDiffModal (Reconcile resolver).
 * Uses T1/T2 density CSS variables (--card-p, --section-gap, --control-h).
 */
export function ListingSectionCard({
  section,
  status = 'not_compared',
  summaryText = '',
  isOpen = false,
  onToggle,
  fixAnchor,
  outpostContent,
  ebayContent,
  finalContent,
  onUseOutpost,
  onUseEbay,
  onPullSection,
  onPushSection,
  useEbayDisabled = false,
  pullDisabled = false,
  pushDisabled = false,
  pullBusy = false,
  pushBusy = false,
  showPullAction = true,
  showPushAction = true,
  notice = null,
  className = '',
  children
}) {
  const meta = SECTION_STATUS_META[status] || SECTION_STATUS_META.not_compared;
  const StatusIcon = STATUS_ICONS[status] || HelpCircle;

  return (
    <section
      id={`listing-section-card-${section.key}`}
      data-testid={`listing-section-card-${section.key}`}
      data-fix-anchor={fixAnchor || section.anchorId}
      data-collapsible-open={isOpen ? 'true' : 'false'}
      data-section-status={status}
      className={`rounded-xl bg-slate-900/80 border border-slate-800 overflow-hidden transition-colors ${
        status === 'differs' ? 'border-rose-500/35' : ''
      } ${className}`}
    >
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={onToggle}
        className="w-full min-h-[var(--control-h)] flex items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-slate-800/50 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          {isOpen ? (
            <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          )}
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-100 whitespace-nowrap">
            {section.number}. {section.title}
          </span>
          <span
            data-testid={`section-status-pill-${section.key}`}
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold border whitespace-nowrap ${meta.badgeClass}`}
          >
            <StatusIcon className="w-2.5 h-2.5 shrink-0" />
            <span>{meta.label}</span>
          </span>
        </div>
        {!isOpen && summaryText && (
          <span className="text-[11px] text-slate-400 truncate max-w-[52%] text-right">
            {summaryText}
          </span>
        )}
      </button>

      <div
        aria-hidden={!isOpen}
        className={isOpen ? 'px-[var(--card-p)] pb-[var(--card-p)] pt-2 border-t border-slate-800/80 space-y-2' : 'hidden'}
      >
          {notice && (
            <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-100 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
              <span>{notice}</span>
            </div>
          )}

          {/* 3-Column Layout: Outpost copy | eBay live copy | Final copy (editable) */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-2">
            <div
              data-testid={`section-col-outpost-${section.key}`}
              className="p-2 rounded-lg bg-slate-950/70 border border-slate-800/90 min-w-0 space-y-1"
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Outpost copy
              </div>
              <div className="text-xs text-slate-200 min-w-0">{outpostContent}</div>
            </div>

            <div
              data-testid={`section-col-ebay-${section.key}`}
              className="p-2 rounded-lg bg-slate-950/70 border border-cyan-500/25 min-w-0 space-y-1"
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-cyan-300">
                eBay live copy
              </div>
              <div className="text-xs text-cyan-100 min-w-0">{ebayContent}</div>
            </div>

            <div
              data-testid={`section-col-final-${section.key}`}
              className="p-2 rounded-lg bg-slate-950/90 border border-amber-500/30 min-w-0 space-y-1"
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300">
                Final copy (editable)
              </div>
              <div className="text-xs text-slate-100 min-w-0">{finalContent}</div>
            </div>
          </div>

          {children}

          {/* Per-section action bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
            <span className="text-[10.5px] text-slate-400 truncate">
              {section.description}
            </span>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {onUseOutpost && (
                <button
                  type="button"
                  onClick={onUseOutpost}
                  data-testid={`section-use-outpost-${section.key}`}
                  className="px-2 py-1 min-h-[28px] rounded-lg text-[10.5px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
                >
                  Use Outpost
                </button>
              )}
              {onUseEbay && (
                <button
                  type="button"
                  disabled={useEbayDisabled}
                  onClick={onUseEbay}
                  data-testid={`section-use-ebay-${section.key}`}
                  className="px-2 py-1 min-h-[28px] rounded-lg text-[10.5px] font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 disabled:opacity-40 cursor-pointer"
                >
                  Use eBay
                </button>
              )}
              {showPullAction && onPullSection && (
                <button
                  type="button"
                  disabled={pullDisabled || pullBusy}
                  onClick={onPullSection}
                  data-testid={`section-pull-${section.key}`}
                  className="px-2.5 py-1 min-h-[28px] rounded-lg text-[10.5px] font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/40 flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                >
                  {pullBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowDownLeft className="w-3 h-3" />}
                  <span>Pull section</span>
                </button>
              )}
              {showPushAction && onPushSection && (
                <button
                  type="button"
                  disabled={pushDisabled || pushBusy}
                  onClick={onPushSection}
                  data-testid={`section-push-${section.key}`}
                  className="px-2.5 py-1 min-h-[28px] rounded-lg text-[10.5px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/40 flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                >
                  {pushBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <ArrowUpRight className="w-3 h-3" />}
                  <span>Push section</span>
                </button>
              )}
            </div>
          </div>
      </div>
    </section>
  );
}
