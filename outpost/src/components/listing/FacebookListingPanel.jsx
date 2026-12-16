import React from 'react';
import { MapPin, Copy, Check, Tag, DollarSign, Truck, AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { computeUtf16Length } from '../../utils/platformListingRules';

const DELIVERY_MODES = [
  { id: 'local_pickup', label: 'Local Pickup' },
  { id: 'shipping', label: 'Shipping Available' },
  { id: 'local_and_shipping', label: 'Local + Shipping' }
];

export function FacebookListingPanel({
  curFacebook,
  deliveryMode,
  onChangeDeliveryMode,
  pickupArea,
  onChangePickupArea,
  customLocalPrice,
  onChangeCustomLocalPrice,
  copiedField,
  fbCopyNotice,
  onDismissCopyNotice,
  onCopy
}) {
  const pricing = curFacebook.pricingComparison || {};
  const tags = Array.isArray(curFacebook.tags) && curFacebook.tags.length > 0
    ? curFacebook.tags
    : (curFacebook.payload?.product_tags || []);
  const tagsText = tags.join(', ');
  const activePriceStr = pricing.activeLocalPrice > 0 ? `$${pricing.activeLocalPrice.toFixed(0)}` : curFacebook.price;
  const allCopyPayload = [
    `Title: ${curFacebook.title}`,
    `Price: ${activePriceStr}`,
    '',
    curFacebook.textBody,
    tagsText ? `\nTags: ${tagsText}` : ''
  ].filter(Boolean).join('\n');

  return (
    <div className="space-y-4">
      {fbCopyNotice && (
        <div className="p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-500/40 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          <span className="flex-1 font-medium">{fbCopyNotice}</span>
          <button
            type="button"
            onClick={onDismissCopyNotice}
            className="text-emerald-300/70 hover:text-white cursor-pointer"
            aria-label="Dismiss copy confirmation"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Delivery Mode Toggle + Pickup Area Preference */}
      <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
            <Truck className="w-4 h-4 text-amber-400" />
            <span>Delivery Mode &amp; Meetup Framing</span>
          </div>
          <div className="flex flex-wrap items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800">
            {DELIVERY_MODES.map(mode => (
              <button
                key={mode.id}
                type="button"
                onClick={() => onChangeDeliveryMode(mode.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                  deliveryMode === mode.id
                    ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode.label}
              </button>
            ))}
          </div>
        </div>

        {deliveryMode !== 'shipping' && (
          <div className="space-y-1">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1">
              <MapPin className="w-3 h-3 text-amber-400" />
              Preferred Pickup Area (Saved Locally per Account)
            </label>
            <input
              type="text"
              value={pickupArea}
              onChange={e => onChangePickupArea(e.target.value)}
              placeholder="e.g. Safe public meetup (Local Police Precinct / QuikTrip Safe Place)"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
            />
          </div>
        )}
      </div>

      {/* Fee-Adjusted Local Cash Pricing Comparison */}
      <div className="p-3.5 rounded-xl bg-slate-900/80 border border-amber-500/25 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
            <DollarSign className="w-4 h-4 text-amber-400" />
            <span>Fee-Adjusted Local Cash vs. eBay Net Comparison</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onCopy(activePriceStr, 'fb_price', `Copied Facebook price (${activePriceStr}) to clipboard.`)}
              className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-amber-300 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 flex items-center gap-1 cursor-pointer"
            >
              {copiedField === 'fb_price' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
              <span>{copiedField === 'fb_price' ? 'Copied!' : 'Copy Price'}</span>
            </button>
          </div>
        </div>

        {pricing.needsCostBasisPrompt && (
          <div className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/30 text-[11px] text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span>{pricing.costBasisNotice}</span>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono tabular-nums">
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
            <div className="text-[10px] text-slate-500 uppercase">eBay List Price</div>
            <div className="font-bold text-slate-200">
              {pricing.ebayListPrice > 0 ? `$${pricing.ebayListPrice.toFixed(2)}` : '--'}
            </div>
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
            <div className="text-[10px] text-slate-500 uppercase">Est. eBay Net</div>
            <div className="font-bold text-slate-300">
              {pricing.ebayNetProceeds > 0 ? `$${pricing.ebayNetProceeds.toFixed(2)}` : '--'}
            </div>
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-emerald-500/30">
            <div className="text-[10px] text-emerald-400/80 uppercase">FB Local Target</div>
            <div className="font-bold text-emerald-400">{activePriceStr}</div>
          </div>
          <div className="p-2 rounded-lg bg-slate-950 border border-slate-800">
            <div className="text-[10px] text-slate-500 uppercase">Buyer Saves / Extra Net</div>
            <div className="font-bold text-amber-300">
              {pricing.buyerSavings > 0 ? `-$${pricing.buyerSavings.toFixed(0)} (${pricing.buyerSavingsPct.toFixed(0)}%)` : '$0'}
              {pricing.extraSellerProfit > 0 ? ` / +$${pricing.extraSellerProfit.toFixed(2)}` : ''}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Custom Local Ask ($):
          </label>
          <input
            type="number"
            min="1"
            step="1"
            value={customLocalPrice}
            onChange={e => onChangeCustomLocalPrice(e.target.value)}
            placeholder={pricing.suggestedLocalPrice > 0 ? String(pricing.suggestedLocalPrice) : 'Auto'}
            className="w-28 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-500"
          />
          {customLocalPrice && (
            <button
              type="button"
              onClick={() => onChangeCustomLocalPrice('')}
              className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              Use Suggested (${pricing.suggestedLocalPrice})
            </button>
          )}
          <span className="text-[11px] text-slate-400 ml-auto font-mono">
            Min Floor: ${pricing.minimumAcceptablePrice > 0 ? pricing.minimumAcceptablePrice.toFixed(2) : '--'}
          </span>
        </div>
      </div>

      {/* Primary + 14-Day Relist Titles */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Primary Marketplace Title ({computeUtf16Length(curFacebook.title || '')}/80 UTF-16)
            </label>
            <button
              type="button"
              onClick={() => onCopy(curFacebook.title, 'fb_title', 'Copied Facebook Marketplace title.')}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'fb_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'fb_title' ? 'Copied!' : 'Copy Title'}</span>
            </button>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-200 select-all">
            {curFacebook.title}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              14-Day Relist Title ({computeUtf16Length(curFacebook.payload?.relist_title || curFacebook.relistTitle || '')}/80 UTF-16)
            </label>
            <button
              type="button"
              onClick={() => onCopy(curFacebook.payload?.relist_title || curFacebook.relistTitle || curFacebook.title, 'fb_relist_title', 'Copied 14-day relist title.')}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'fb_relist_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'fb_relist_title' ? 'Copied!' : 'Copy Relist'}</span>
            </button>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-amber-200/90 select-all">
            {curFacebook.payload?.relist_title || curFacebook.relistTitle || curFacebook.title}
          </div>
        </div>
      </div>

      {/* Product Tags */}
      {tags.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1">
              <Tag className="w-3 h-3 text-amber-400" />
              Searchable Tags ({tags.length} tags)
            </label>
            <button
              type="button"
              onClick={() => onCopy(tagsText, 'fb_tags', `Copied ${tags.length} Facebook Marketplace tags.`)}
              className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'fb_tags' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'fb_tags' ? 'Copied!' : 'Copy Tags'}</span>
            </button>
          </div>
          <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-wrap gap-1.5">
            {tags.map(tag => (
              <span key={tag} className="px-2 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] font-mono text-slate-300">
                {tag}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Description & 1-Click Action Row */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Plain-Text Marketplace Description (Above-the-Fold Hook + Specs)
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onCopy(curFacebook.textBody, 'fb_desc', 'Copied Facebook Marketplace description.')}
              className="px-3 py-1 rounded-lg text-xs text-amber-300 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 flex items-center gap-1 font-bold cursor-pointer"
            >
              {copiedField === 'fb_desc' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'fb_desc' ? 'Copied!' : 'Copy Description'}</span>
            </button>
            <button
              type="button"
              onClick={() => onCopy(allCopyPayload, 'fb_all', 'Copied full Facebook Marketplace bundle (Title, Price, Description & Tags).')}
              className="px-3 py-1 rounded-lg text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 flex items-center gap-1 cursor-pointer"
            >
              {copiedField === 'fb_all' ? <Check className="w-3.5 h-3.5 text-slate-950" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedField === 'fb_all' ? 'All Copied!' : 'Copy All'}</span>
            </button>
          </div>
        </div>
        <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 text-xs font-mono text-slate-300 whitespace-pre-wrap select-all max-h-80 overflow-y-auto leading-relaxed">
          {curFacebook.textBody}
        </div>
      </div>
    </div>
  );
}
