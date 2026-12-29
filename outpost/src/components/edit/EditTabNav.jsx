import React from 'react';
import { Tag, DollarSign, ClipboardCheck, ShoppingBag, Receipt, Activity, Sparkles } from 'lucide-react';
import { ITEM_MODAL_TABS, resolveItemModalTab } from '../../utils/itemModalTabs.js';

const ICON_MAP = {
  Tag,
  DollarSign,
  ClipboardCheck,
  ShoppingBag,
  Receipt,
  Activity,
  Sparkles
};

export const TABS = ITEM_MODAL_TABS;

export function EditTabNav({ activeTab, setActiveTab, form, completeness = null, isVine = false }) {
  const isSold = form?.status === 'Sold';
  const effectiveIsVine = Boolean(isVine || form?.is_vinescout);
  const effectiveActiveTab = resolveItemModalTab(activeTab, { isSold, isVine: effectiveIsVine }).tab;
  const visibleTabs = TABS.filter(tab => tab.conditional !== 'vine' || effectiveIsVine);

  const readinessDeductionCount = (!isSold && completeness && Array.isArray(completeness.categories))
    ? completeness.categories.reduce((sum, c) => sum + (Array.isArray(c.deductions) ? c.deductions.length : 0), 0)
    : null;
  const readinessScore = completeness && Number.isFinite(Number(completeness.score)) ? Number(completeness.score) : null;

  return (
    <div
      className={`border-b border-slate-800 bg-slate-950/60 flex-shrink-0 grid ${
        effectiveIsVine ? 'grid-cols-6' : 'grid-cols-5'
      } sm:flex sm:items-center sm:px-6 sm:gap-1 lg:gap-2`}
      role="tablist"
      aria-label="Item edit sections"
    >
      {visibleTabs.map(tab => {
        const iconKey = (tab.id === 'listing' && isSold && tab.soldIcon) ? tab.soldIcon : tab.icon;
        const Icon = ICON_MAP[iconKey] || Tag;
        const isActive = effectiveActiveTab === tab.id;
        const displayLabel = (tab.id === 'listing' && isSold && tab.soldLabel) ? tab.soldLabel : tab.label;
        const shortLabel = (tab.id === 'listing' && isSold && tab.soldShortLabel) ? tab.soldShortLabel : (tab.shortLabel || displayLabel);

        // Visual indicator dots for linked / enriched state
        const showDetailsDot = tab.id === 'details' && Boolean(form?.cert_number || form?.authenticator);
        const showPricingDot = tab.id === 'pricing' && Boolean(form?.comp_1 || form?.active_comp_1);
        const showListingDot = tab.id === 'listing' && Boolean(form?.ebay_listing_id || form?.sale_id || isSold);
        const showActivityDot = tab.id === 'activity' && Boolean(form?.analytics_fetched_at);
        const showVineDot = tab.id === 'vine' && Boolean(form?.is_vinescout || form?.asin || form?.order_id);

        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => setActiveTab(tab.id)}
            className={`relative min-h-[40px] py-2 px-1 sm:py-3 sm:px-3 lg:px-4 text-[10px] sm:text-xs font-bold border-b-2 whitespace-nowrap transition-all flex flex-col sm:flex-row items-center justify-center sm:justify-start gap-0.5 sm:gap-2 min-w-0 cursor-pointer ${
              isActive
                ? 'border-amber-400 text-amber-400 bg-amber-500/5'
                : 'border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-900/40'
            }`}
          >
            <Icon className={`w-3.5 h-3.5 flex-shrink-0 ${isActive ? 'text-amber-400' : 'text-slate-400'}`} />
            <span className="hidden sm:inline">{displayLabel}</span>
            <span className="sm:hidden truncate max-w-full leading-tight">{shortLabel}</span>

            {showDetailsDot && (
              <span
                className="hidden sm:inline-block w-2 h-2 rounded-full bg-cyan-400 shadow-sm flex-shrink-0"
                title="Details & Auth configured"
              />
            )}
            {showPricingDot && (
              <span
                className="hidden sm:inline-block w-2 h-2 rounded-full bg-amber-400 shadow-sm flex-shrink-0"
                title="Market comps entered"
              />
            )}
            {tab.id === 'readiness' && readinessDeductionCount !== null && (
              readinessDeductionCount > 0 ? (
                <span
                  className={`absolute top-1 right-1 sm:static px-1 sm:px-1.5 py-0 rounded-full text-[9px] sm:text-[10px] font-mono font-bold border leading-3.5 sm:leading-4 flex-shrink-0 ${
                    readinessScore !== null && readinessScore < 60
                      ? 'bg-red-500/20 text-red-300 border-red-500/40'
                      : 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                  }`}
                  title={`${readinessDeductionCount} actionable fix(es) remaining`}
                >
                  {readinessDeductionCount}
                </span>
              ) : (
                <span
                  className="hidden sm:inline-block w-2 h-2 rounded-full bg-emerald-400 shadow-sm flex-shrink-0"
                  title={`Listing completeness 100/100${completeness?.excluded_note ? ` (${completeness.excluded_note})` : ''}`}
                />
              )
            )}
            {showListingDot && (
              <span
                className="hidden sm:inline-block w-2 h-2 rounded-full bg-emerald-400 shadow-sm flex-shrink-0"
                title={isSold ? 'Completed sale and fee ledger active' : 'Listing connection active'}
              />
            )}
            {showActivityDot && (
              <span
                className="hidden sm:inline-block w-2 h-2 rounded-full bg-purple-400 shadow-sm flex-shrink-0"
                title="Performance analytics active"
              />
            )}
            {showVineDot && (
              <span
                className="hidden sm:inline-block w-2 h-2 rounded-full bg-teal-400 shadow-sm flex-shrink-0"
                title="Linked to VineScout / Vine"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
