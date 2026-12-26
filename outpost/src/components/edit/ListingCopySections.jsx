import React, { useState, useEffect } from 'react';
import { FileText, ChevronDown, ChevronUp, Calendar } from 'lucide-react';
import { getSmartListingWindow } from '../../utils/itemCategories';
import { GuidedFixBanner } from './GuidedFixBanner';

/**
 * ListingCopySpecsCard - Listing Copy Specs, Bullet Features & Fitment drawer.
 * Moved from EditTabDetails to the Listing tab (merged with Cross-Platform Listing Builder).
 */
export function ListingCopySpecsCard({
  form,
  updateField,
  isAutomotive = false,
  activeFixGuide = null,
  onDismissFixGuide,
  onBackToReadiness,
  onOpenCopyModal
}) {
  const isAnchorActive = activeFixGuide?.anchorId === 'fix-anchor-listing-specs';
  const [expanded, setExpanded] = useState(
    Boolean(isAnchorActive || form?.specs || form?.features || form?.compatibility)
  );

  useEffect(() => {
    if (isAnchorActive) setExpanded(true);
  }, [isAnchorActive]);

  return (
    <div
      data-fix-anchor="fix-anchor-listing-specs"
      className={`p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2.5 ${
        isAnchorActive ? 'ring-2 ring-amber-400/90 border-amber-400/80 shadow-lg shadow-amber-500/15 transition-all' : ''
      }`}
    >
      <GuidedFixBanner
        guide={activeFixGuide}
        anchorId="fix-anchor-listing-specs"
        onDismiss={onDismissFixGuide}
        onBackToReadiness={onBackToReadiness}
        actionButton={onOpenCopyModal && activeFixGuide?.actionType === 'open_listing_builder' ? (
          <button
            type="button"
            onClick={onOpenCopyModal}
            className="px-2.5 py-1 rounded-lg text-[10.5px] font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-400/40 cursor-pointer"
          >
            Open Listing Workspace
          </button>
        ) : null}
      />

      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        className="w-full flex items-center justify-between min-h-[36px] sm:min-h-0 py-1 text-xs font-semibold text-slate-300 hover:text-white cursor-pointer"
      >
        <span className="flex items-center gap-1.5">
          <FileText className="w-3.5 h-3.5 text-amber-400" />
          <span>Listing Copy Specs, Bullet Features &amp; Fitment</span>
          {(form?.specs || form?.features || form?.compatibility) && (
            <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              Populated
            </span>
          )}
        </span>
        {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {expanded && (
        <div className="pt-2.5 border-t border-slate-800/60 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Condition Header Banner</label>
              <input
                type="text"
                data-fix-focus="true"
                value={form?.condition_header || ''}
                onChange={e => updateField('condition_header', e.target.value)}
                className="input-field text-xs"
                placeholder="e.g. AUTHENTIC HAND-SIGNED COLLECTIBLE"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Condition Subheader</label>
              <input
                type="text"
                value={form?.condition_subheader || ''}
                onChange={e => updateField('condition_subheader', e.target.value)}
                className="input-field text-xs"
                placeholder="e.g. Like new from smoke-free collection"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Key Bullet Features (1 per line)</label>
              <textarea
                rows={3}
                value={form?.features || ''}
                onChange={e => updateField('features', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="Hand-signed in silver paint pen&#10;Includes JSA COA card"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Item Specifics / Specs (Key: Value)</label>
              <textarea
                rows={3}
                value={form?.specs || ''}
                onChange={e => updateField('specs', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="Brand: Riddell&#10;Color: Black"
              />
            </div>
          </div>

          {(isAutomotive || form?.compatibility) && (
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                Vehicle / Fitment Compatibility (Make: ... / Model: Years)
              </label>
              <textarea
                rows={2}
                value={form?.compatibility || ''}
                onChange={e => updateField('compatibility', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="Polaris RZR XP 1000: 2019-2023"
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * ListingWindowCard - Target Listing Window & Seasonality control.
 * Moved from EditTabDetails to the Listing tab.
 */
export function ListingWindowCard({ form, updateField, activeItemType }) {
  return (
    <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2">
      <label className="text-xs font-bold text-slate-300 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5">
          <Calendar className="w-3.5 h-3.5 text-amber-400" />
          <span>Target Listing Window &amp; Seasonality</span>
        </span>
        <button
          type="button"
          onClick={() => updateField(
            'best_listing_window',
            getSmartListingWindow(activeItemType, form?.category, form?.sport_genre, form?.item_name)
          )}
          className="text-[10px] font-bold text-amber-400 hover:text-amber-300 cursor-pointer"
        >
          Auto-fill
        </button>
      </label>
      <input
        type="text"
        value={form?.best_listing_window || ''}
        onChange={e => updateField('best_listing_window', e.target.value)}
        className="input-field text-xs"
        placeholder="e.g. NFL Kickoff, Playoffs, Tour Dates, Holiday"
      />
    </div>
  );
}
