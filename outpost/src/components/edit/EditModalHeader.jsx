import React from 'react';
import { Package, X, ShieldCheck, Tag, ExternalLink, Check, Loader2, AlertTriangle, Pencil, Sparkles } from 'lucide-react';
import { STATUS_META } from '../../utils/constants';
import { computeListingReadiness } from '../../utils/listingReadiness';
import { getEbayPublishAction } from '../../../functions/utils/syncModel.js';

function normalizeHttps(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://');
  return trimmed;
}

export function EditModalHeader({ form, item, isDirty, autoSaving, autoSavedTime, autoSaveError, updateField, onOpenCopyModal, onClose }) {
  const [imgError, setImgError] = React.useState(false);
  const [editingTitle, setEditingTitle] = React.useState(false);
  const [titleDraft, setTitleDraft] = React.useState('');
  const titleInputRef = React.useRef(null);
  const statusMeta = STATUS_META[form.status] || STATUS_META['Available'];
  const title = form.item_name || item?.item_name || 'Untitled Inventory Item';
  const isRecentlySaved = autoSavedTime && (Date.now() - autoSavedTime < 4000);

  const startTitleEdit = () => {
    if (!updateField) return;
    setTitleDraft(form.item_name || item?.item_name || '');
    setEditingTitle(true);
    setTimeout(() => titleInputRef.current?.focus(), 0);
  };

  const commitTitleEdit = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && updateField) {
      updateField('item_name', trimmed);
    }
    setEditingTitle(false);
  };

  const cancelTitleEdit = () => {
    setEditingTitle(false);
  };

  // Extract primary image URL safely from item or form
  let rawImg = item?.image_url || null;
  if (!rawImg && item?.attributes) {
    try {
      const parsed = typeof item.attributes === 'string' ? JSON.parse(item.attributes) : item.attributes;
      rawImg = parsed?.ebay_image_url || parsed?.image_url || (Array.isArray(parsed?.image_urls) ? parsed.image_urls[0] : null);
    } catch (_) {}
  }
  const imageUrl = normalizeHttps(rawImg);

  return (
    <div className="flex items-center justify-between px-4 py-3 sm:px-6 sm:py-4 border-b border-slate-800 bg-slate-950/90 backdrop-blur-md flex-shrink-0">
      <div className="flex items-center gap-3 flex-1 min-w-0 pr-4">
        <div className="w-12 h-12 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-center text-amber-400 flex-shrink-0 shadow-inner overflow-hidden relative">
          {imageUrl && !imgError ? (
            <img
              src={imageUrl}
              alt="Thumbnail"
              className="w-full h-full object-cover"
              onError={() => setImgError(true)}
            />
          ) : (
            <Package className="w-5 h-5 text-amber-400/80" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            {editingTitle ? (
              <div className="flex items-center gap-1.5 flex-1 min-w-0 max-w-xl">
                <input
                  ref={titleInputRef}
                  type="text"
                  value={titleDraft}
                  onChange={e => setTitleDraft(e.target.value)}
                  onBlur={commitTitleEdit}
                  onKeyDown={e => {
                    if (e.key === 'Enter') { e.preventDefault(); commitTitleEdit(); }
                    else if (e.key === 'Escape') { e.preventDefault(); cancelTitleEdit(); }
                  }}
                  aria-label="Edit item title"
                  className="w-full px-2.5 py-1 rounded-lg bg-slate-900 border border-amber-500/60 text-sm sm:text-base font-bold text-white focus:outline-none focus:ring-2 focus:ring-amber-500/40"
                />
                <button
                  type="button"
                  onMouseDown={e => e.preventDefault()}
                  onClick={commitTitleEdit}
                  className="p-1.5 rounded-lg bg-amber-500/20 text-amber-300 hover:bg-amber-500/30 border border-amber-500/40 cursor-pointer flex-shrink-0"
                  title="Apply title"
                  aria-label="Apply title"
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={startTitleEdit}
                className="group/title flex items-center gap-1.5 min-w-0 max-w-md sm:max-w-lg text-left rounded-md px-1 -mx-1 py-0.5 hover:bg-slate-800/70 transition-colors cursor-pointer"
                title={updateField ? `${title} (Click to edit title)` : title}
              >
                <h2 className="text-base font-bold text-white leading-tight min-w-0 flex items-center gap-2 group-hover/title:text-amber-300 transition-colors">
                  <span className="min-w-0 break-words line-clamp-2 sm:block sm:truncate">
                    {title}
                  </span>
                </h2>
                {updateField && (
                  <Pencil className="w-3.5 h-3.5 text-slate-400 group-hover/title:text-amber-400 flex-shrink-0 transition-colors" />
                )}
              </button>
            )}
            {autoSaving ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-300 border border-amber-500/30 animate-pulse">
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                Saving...
              </span>
            ) : autoSaveError ? (
              // T-11 item 9: a failed auto-save must be visible, not console-only.
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-500/10 text-red-400 border border-red-500/30"
                title={autoSaveError}
              >
                <AlertTriangle className="w-2.5 h-2.5" />
                Auto-save failed
              </span>
            ) : isRecentlySaved ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                <Check className="w-3 h-3" />
                Auto-saved
              </span>
            ) : isDirty ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/30 animate-pulse">
                <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />
                Unsaved Changes
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-2 mt-1 text-xs text-slate-400 flex-wrap">
            <span className="font-mono text-slate-400">
              ID: <span className="text-slate-200">{item?.id ? item.id.slice(0, 8) : '--'}</span>
            </span>
            {form.sku && (
              <>
                <span className="text-slate-600">•</span>
                <span className="font-mono text-amber-400/90 font-semibold bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20 text-[11px]">
                  SKU: {form.sku}
                </span>
              </>
            )}
            {form.ebay_listing_id && (
              <>
                <span className="text-slate-600">•</span>
                <a
                  href={`https://www.ebay.com/itm/${form.ebay_listing_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-amber-400 hover:text-amber-300 font-mono bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20 hover:border-amber-500/40 transition-colors"
                  title="Open live eBay listing"
                >
                  <ExternalLink className="w-2.5 h-2.5" />
                  eBay #{form.ebay_listing_id}
                </a>
              </>
            )}
            {form.category && (
              <>
                <span className="text-slate-600">•</span>
                <span className="text-slate-300 font-medium">
                  {form.category}{form.item_subtype ? ` (${form.item_subtype})` : ''}
                </span>
              </>
            )}
            {form.item_condition && (
              <>
                <span className="text-slate-600">•</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-slate-800 text-slate-200 border border-slate-700">
                  {form.item_condition}
                </span>
              </>
            )}
            {form.prep_status && form.prep_status !== 'Ready' && (
              <>
                <span className="text-slate-600">•</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/35">
                  Prep: {form.prep_status}
                </span>
              </>
            )}
            {form.framing_status && form.framing_status !== 'Unframed' && (
              <>
                <span className="text-slate-600">•</span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/10 text-cyan-300 border border-cyan-500/25">
                  {form.framing_status}
                </span>
              </>
            )}
            {form.storage_location && (
              <>
                <span className="text-slate-600">•</span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-900 text-slate-300 border border-slate-700/80">
                  Bin: {form.storage_location}
                </span>
              </>
            )}
            <span className="text-slate-600">•</span>
            <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold border ${statusMeta.bg} ${statusMeta.border} ${statusMeta.color}`}>
              {form.status}
            </span>
            {form.status !== 'Sold' && (() => {
              const readiness = computeListingReadiness({ ...item, ...form });
              return (
                <div className="relative group/ready inline-block">
                  <button
                    type="button"
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-mono font-bold border cursor-help ${
                      readiness.level === 'ready'
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : readiness.level === 'blocked'
                        ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
                        : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                    }`}
                    aria-label={`Listing readiness ${readiness.score} of ${readiness.maxScore}`}
                  >
                    {readiness.level === 'ready' ? 'Ready' : readiness.level === 'blocked' ? 'Blocked' : 'Readiness'} {readiness.score}/{readiness.maxScore}
                  </button>
                  <div className="hidden group-hover/ready:block group-focus-within/ready:block absolute left-0 top-full mt-1.5 z-50 w-64 p-3 rounded-xl bg-slate-950/95 border border-slate-700/80 shadow-2xl text-[11px] space-y-1">
                    <div className="font-bold text-slate-200 border-b border-slate-800 pb-1 mb-1 flex items-center justify-between">
                      <span>Listing Readiness</span>
                      <span className="font-mono text-amber-300">{readiness.score}/{readiness.maxScore}</span>
                    </div>
                    {readiness.missing.map(msg => (
                      <div key={msg} className="flex items-center gap-1.5 text-amber-300">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-400 flex-shrink-0" />
                        <span>{msg}</span>
                      </div>
                    ))}
                    {readiness.passed.map(msg => (
                      <div key={msg} className="flex items-center gap-1.5 text-emerald-400/90">
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 flex-shrink-0" />
                        <span>{msg}</span>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
        {onOpenCopyModal && (() => {
          const publishAction = getEbayPublishAction({ ...item, ...form });
          return (
            <button
              type="button"
              onClick={onOpenCopyModal}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 sm:px-3.5 sm:py-1.5 rounded-full text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 border border-amber-400/60 shadow-md shadow-amber-500/20 active:scale-95 transition-all cursor-pointer whitespace-nowrap"
              title={`Open Multi-Channel Listing Creator (${publishAction.label})`}
            >
              <Sparkles className="w-3.5 h-3.5 flex-shrink-0" />
              <span className="hidden sm:inline">{publishAction.label}</span>
              <span className="sm:hidden">{publishAction.shortLabel}</span>
            </button>
          );
        })()}

        <button
          type="button"
          onClick={onClose}
          className="w-9 h-9 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-800 transition-colors flex-shrink-0 cursor-pointer"
          title="Close (Esc)"
          aria-label="Close modal"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
