import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  MapPin, Copy, Check, Tag, DollarSign, Truck, AlertTriangle,
  CheckCircle2, X, RefreshCw, ExternalLink, Loader2, Trash2, Save, Sparkles, RotateCcw
} from 'lucide-react';
import { computeUtf16Length } from '../../utils/platformListingRules';
import { computeFacebookChannelMatrix } from '../../utils/facebookPricing';
import {
  getFacebookChannelListing,
  saveFacebookChannelListing,
  renewFacebookChannelListing,
  deleteFacebookChannelListing
} from '../../utils/auctionApi';
import { formatEasternDateTime } from '../../utils/dateFormat';

const DELIVERY_MODES = [
  { id: 'local_pickup', label: 'Local Pickup' },
  { id: 'shipping', label: 'Shipping Available' },
  { id: 'local_and_shipping', label: 'Local + Shipping' }
];

const CHANNEL_STATUS_OPTIONS = [
  { id: 'draft', label: 'Draft' },
  { id: 'active', label: 'Active' },
  { id: 'pending_pickup', label: 'Pending Pickup' },
  { id: 'needs_delist', label: 'Needs Delist' },
  { id: 'sold', label: 'Sold' },
  { id: 'ended', label: 'Ended' }
];

function statusPillClasses(status) {
  switch (status) {
    case 'active':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'pending_pickup':
      return 'bg-sky-500/15 text-sky-300 border-sky-500/35';
    case 'needs_delist':
      return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
    case 'sold':
      return 'bg-purple-500/15 text-purple-300 border-purple-500/35';
    case 'ended':
      return 'bg-slate-800 text-slate-300 border-slate-700';
    default:
      return 'bg-blue-500/15 text-blue-300 border-blue-500/35';
  }
}

export function FacebookListingPanel({
  item = null,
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
  onCopy,
  onOpenAiTitleSuggestions,
  hasCustomTitle = false,
  onResetCustomTitle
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

  // D1-backed Facebook channel tracking state
  const reqIdRef = useRef(0);
  const [channelRow, setChannelRow] = useState(null);
  const [doubleSell, setDoubleSell] = useState({ fb_active_while_sold: false, ebay_active_while_fb_sold: false, has_double_sell_risk: false });
  const [staleRenew, setStaleRenew] = useState(false);
  const [loadingChannel, setLoadingChannel] = useState(false);
  const [savingChannel, setSavingChannel] = useState(false);
  const [channelFeedback, setChannelFeedback] = useState(null);

  const [fbStatus, setFbStatus] = useState('draft');
  const [fbListingUrl, setFbListingUrl] = useState('');
  const [fbEstShip, setFbEstShip] = useState('6.95');
  const [fbNotes, setFbNotes] = useState('');

  const loadChannelState = useCallback(async () => {
    if (!item?.id) return;
    const reqId = ++reqIdRef.current;
    setLoadingChannel(true);
    try {
      const res = await getFacebookChannelListing(item.id);
      if (reqId !== reqIdRef.current) return;
      const row = res?.channel_listing || null;
      setChannelRow(row);
      setDoubleSell(res?.double_sell || { fb_active_while_sold: false, ebay_active_while_fb_sold: false, has_double_sell_risk: false });
      setStaleRenew(Boolean(res?.stale_renew_14d));
      if (row) {
        setFbStatus(row.channel_status || 'draft');
        setFbListingUrl(row.listing_url || '');
        setFbEstShip(row.est_shipping_cost != null ? String(row.est_shipping_cost) : '0');
        setFbNotes(row.notes || '');
        if (row.delivery_mode && row.delivery_mode !== deliveryMode && onChangeDeliveryMode) {
          onChangeDeliveryMode(row.delivery_mode);
        }
        if (row.list_price != null && Number(row.list_price) > 0 && !customLocalPrice && onChangeCustomLocalPrice) {
          onChangeCustomLocalPrice(String(row.list_price));
        }
      } else {
        setFbStatus('draft');
        setFbListingUrl('');
        setFbEstShip(item?.est_shipping_cost != null ? String(item.est_shipping_cost) : '6.95');
        setFbNotes('');
      }
    } catch (_) {
      if (reqId !== reqIdRef.current) return;
    } finally {
      if (reqId === reqIdRef.current) setLoadingChannel(false);
    }
  }, [item?.id]);

  useEffect(() => {
    loadChannelState();
  }, [loadChannelState]);

  const channelMatrix = useMemo(() => {
    const parsedShip = Number(fbEstShip);
    return computeFacebookChannelMatrix(item || {}, {
      localPrice: customLocalPrice || (channelRow?.list_price != null ? channelRow.list_price : undefined),
      estShippingCost: Number.isFinite(parsedShip) && parsedShip >= 0 ? parsedShip : (item?.est_shipping_cost ?? 0)
    });
  }, [item, customLocalPrice, channelRow?.list_price, fbEstShip]);

  const handleSaveChannel = async (overrideStatus) => {
    if (!item?.id) return;
    setSavingChannel(true);
    setChannelFeedback(null);
    try {
      const targetStatus = overrideStatus || fbStatus;
      const numericPrice = customLocalPrice !== '' && customLocalPrice != null
        ? Number(customLocalPrice)
        : (channelMatrix.askPrice > 0 ? channelMatrix.askPrice : null);
      const numericShip = Number(fbEstShip);
      const res = await saveFacebookChannelListing(item.id, {
        channel_status: targetStatus,
        delivery_mode: deliveryMode || 'local_pickup',
        list_price: numericPrice !== null && Number.isFinite(numericPrice) ? numericPrice : null,
        est_shipping_cost: deliveryMode === 'local_pickup' ? 0 : (Number.isFinite(numericShip) && numericShip >= 0 ? numericShip : 0),
        listing_url: fbListingUrl.trim() || null,
        pickup_area: pickupArea || null,
        notes: fbNotes.trim() || null
      });
      setChannelRow(res?.channel_listing || null);
      setFbStatus(res?.channel_listing?.channel_status || targetStatus);
      setDoubleSell(res?.double_sell || { fb_active_while_sold: false, ebay_active_while_fb_sold: false, has_double_sell_risk: false });
      setStaleRenew(Boolean(res?.stale_renew_14d));
      setChannelFeedback({ type: 'success', text: `Saved Facebook status: ${targetStatus.replace(/_/g, ' ')}.` });
    } catch (err) {
      setChannelFeedback({ type: 'error', text: err?.message || 'Failed to save Facebook channel status.' });
    } finally {
      setSavingChannel(false);
    }
  };

  const handleRenewChannel = async () => {
    if (!item?.id) return;
    setSavingChannel(true);
    setChannelFeedback(null);
    try {
      const res = await renewFacebookChannelListing(item.id);
      setChannelRow(res?.channel_listing || null);
      setStaleRenew(false);
      setChannelFeedback({ type: 'success', text: 'Marked Facebook listing renewed today.' });
    } catch (err) {
      setChannelFeedback({ type: 'error', text: err?.message || 'Failed to mark listing renewed.' });
    } finally {
      setSavingChannel(false);
    }
  };

  const handleDeleteChannel = async () => {
    if (!item?.id) return;
    setSavingChannel(true);
    setChannelFeedback(null);
    try {
      await deleteFacebookChannelListing(item.id);
      setChannelRow(null);
      setFbStatus('draft');
      setFbListingUrl('');
      setFbNotes('');
      setStaleRenew(false);
      setDoubleSell({ fb_active_while_sold: false, ebay_active_while_fb_sold: false, has_double_sell_risk: false });
      setChannelFeedback({ type: 'info', text: 'Removed Facebook Marketplace tracking for this item.' });
    } catch (err) {
      setChannelFeedback({ type: 'error', text: err?.message || 'Failed to remove Facebook tracking.' });
    } finally {
      setSavingChannel(false);
    }
  };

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

      {/* Critical Double-Sell Alert Banner (never auto-ends eBay) */}
      {doubleSell?.fb_active_while_sold && (
        <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-100 text-xs space-y-1.5">
          <div className="flex items-center gap-2 font-bold text-rose-300">
            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
            <span>Double-Sell Risk: Sold in Outpost while Facebook listing is still {channelRow?.channel_status?.replace(/_/g, ' ')}</span>
          </div>
          <p className="text-rose-200/90 leading-relaxed">
            Remove this post on Facebook Marketplace and update its status to Ended or Sold below.
          </p>
          {channelRow?.listing_url && (
            <a
              href={channelRow.listing_url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-rose-300 hover:text-white font-semibold underline"
            >
              Open Facebook Post <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      )}

      {doubleSell?.ebay_active_while_fb_sold && (
        <div className="p-3 rounded-xl bg-rose-950/70 border border-rose-500/50 text-rose-100 text-xs space-y-1.5">
          <div className="flex items-center gap-2 font-bold text-rose-300">
            <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
            <span>Double-Sell Risk: Sold on Facebook while eBay listing #{item?.ebay_listing_id} is Active</span>
          </div>
          <p className="text-rose-200/90 leading-relaxed">
            Outpost never auto-ends eBay listings. Open Seller Hub to review and end listing #{item?.ebay_listing_id} manually.
          </p>
          {item?.ebay_listing_id && (
            <a
              href={`https://www.ebay.com/itm/${item.ebay_listing_id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-rose-300 hover:text-white font-semibold underline"
            >
              Open eBay Listing <ExternalLink className="w-3 h-3" />
            </a>
          )}
        </div>
      )}

      {/* Facebook Marketplace Channel Tracking Card (D1-backed) */}
      {item?.id && (
        <div className="p-3.5 rounded-xl bg-slate-900/85 border border-sky-500/25 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="text-xs font-bold text-sky-300">Facebook Channel Status</span>
              {loadingChannel ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
              ) : (
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${statusPillClasses(channelRow?.channel_status || 'draft')}`}>
                  {channelRow ? channelRow.channel_status.replace(/_/g, ' ').toUpperCase() : 'NOT TRACKED'}
                </span>
              )}
              {staleRenew && (
                <span className="px-2 py-0.5 rounded text-[10px] font-bold border bg-amber-500/20 text-amber-300 border-amber-500/40">
                  Due for Renew (&gt;14d)
                </span>
              )}
            </div>
            {channelRow?.listing_url && (
              <a
                href={channelRow.listing_url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-semibold text-sky-300 hover:text-sky-200 inline-flex items-center gap-1"
              >
                Open FB Post <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div className="space-y-1">
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Status</label>
              <select
                value={fbStatus}
                onChange={e => setFbStatus(e.target.value)}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
              >
                {CHANNEL_STATUS_OPTIONS.map(opt => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </select>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Facebook Post URL (Optional)</label>
              <input
                type="url"
                value={fbListingUrl}
                onChange={e => setFbListingUrl(e.target.value)}
                placeholder="https://www.facebook.com/marketplace/item/..."
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-sky-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {deliveryMode !== 'local_pickup' && (
              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Est. Ship Label ($)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={fbEstShip}
                  onChange={e => setFbEstShip(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-slate-200"
                />
              </div>
            )}
            <div className={`space-y-1 ${deliveryMode !== 'local_pickup' ? 'sm:col-span-2' : 'sm:col-span-3'}`}>
              <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Channel Notes (Pickup window, buyer offer, etc.)</label>
              <input
                type="text"
                value={fbNotes}
                onChange={e => setFbNotes(e.target.value)}
                placeholder="Optional internal note for Facebook Marketplace"
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-slate-200 placeholder-slate-500"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="text-[11px] text-slate-400 space-x-3">
              {channelRow?.posted_at && (
                <span>Posted: <strong className="text-slate-300">{formatEasternDateTime(channelRow.posted_at)}</strong></span>
              )}
              {channelRow?.last_renewed_at && (
                <span>Renewed: <strong className="text-slate-300">{formatEasternDateTime(channelRow.last_renewed_at)}</strong></span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {channelRow?.channel_status === 'active' && (
                <button
                  type="button"
                  disabled={savingChannel}
                  onClick={handleRenewChannel}
                  className="px-2.5 py-1.5 rounded-lg text-[11px] font-bold text-amber-300 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  Mark Renewed
                </button>
              )}
              <button
                type="button"
                disabled={savingChannel}
                onClick={() => handleSaveChannel()}
                className="px-3 py-1.5 rounded-lg text-[11px] font-bold text-slate-950 bg-sky-400 hover:bg-sky-300 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
              >
                {savingChannel ? <Loader2 className="w-3 h-3 animate-spin" /> : <Save className="w-3 h-3" />}
                Save FB Tracking
              </button>
              {channelRow && (
                <button
                  type="button"
                  disabled={savingChannel}
                  onClick={handleDeleteChannel}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-slate-800 border border-slate-700 disabled:opacity-50 cursor-pointer"
                  aria-label="Remove Facebook tracking"
                  title="Remove Facebook tracking"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {channelFeedback && (
            <div className={`p-2 rounded-lg text-xs border ${
              channelFeedback.type === 'success'
                ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-200'
                : channelFeedback.type === 'info'
                  ? 'bg-blue-950/50 border-blue-500/40 text-blue-200'
                  : 'bg-rose-950/50 border-rose-500/40 text-rose-200'
            }`}>
              {channelFeedback.text}
            </div>
          )}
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

      {/* 3-Channel Economics Matrix: eBay vs FB Local (0%) vs FB Shipped (5%) */}
      <div className="p-3.5 rounded-xl bg-slate-900/80 border border-amber-500/25 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
            <DollarSign className="w-4 h-4 text-amber-400" />
            <span>eBay vs. FB Local (0%) vs. FB Shipped (5%)</span>
          </div>
          <button
            type="button"
            onClick={() => onCopy(activePriceStr, 'fb_price', `Copied Facebook price (${activePriceStr}) to clipboard.`)}
            className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-amber-300 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 flex items-center gap-1 cursor-pointer"
          >
            {copiedField === 'fb_price' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            <span>{copiedField === 'fb_price' ? 'Copied!' : 'Copy Price'}</span>
          </button>
        </div>

        {channelMatrix.needsCostBasisPrompt && (
          <div className="p-2 rounded-lg bg-amber-950/50 border border-amber-500/30 text-[11px] text-amber-200 flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-400" />
            <span>{channelMatrix.costBasisNotice}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs font-mono tabular-nums">
          <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
            <div className="text-[10px] font-sans font-bold uppercase text-slate-400">eBay Reference</div>
            <div className="flex justify-between">
              <span className="text-slate-400">List:</span>
              <span className="text-slate-200 font-bold">{channelMatrix.ebay.listPrice > 0 ? `$${channelMatrix.ebay.listPrice.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Fees+Ship:</span>
              <span className="text-rose-300">{channelMatrix.ebay.feesAndShip > 0 ? `-$${channelMatrix.ebay.feesAndShip.toFixed(2)}` : '$0.00'}</span>
            </div>
            <div className="flex justify-between pt-1 border-t border-slate-800">
              <span className="text-slate-400">Est. Net:</span>
              <span className="text-slate-200 font-bold">{channelMatrix.ebay.netProceeds > 0 ? `$${channelMatrix.ebay.netProceeds.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-slate-400">Floor:</span>
              <span className="text-slate-300">{channelMatrix.ebay.floorPrice > 0 ? `$${channelMatrix.ebay.floorPrice.toFixed(2)}` : '--'}</span>
            </div>
          </div>

          <div className="p-2.5 rounded-lg bg-slate-950 border border-emerald-500/35 space-y-1">
            <div className="text-[10px] font-sans font-bold uppercase text-emerald-300">FB Local (0% Fee)</div>
            <div className="flex justify-between">
              <span className="text-slate-400">Ask:</span>
              <span className="text-emerald-300 font-bold">{channelMatrix.fbLocal.listPrice > 0 ? `$${channelMatrix.fbLocal.listPrice.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">Fees+Ship:</span>
              <span className="text-emerald-400">$0.00</span>
            </div>
            <div className="flex justify-between pt-1 border-t border-slate-800">
              <span className="text-slate-400">Net Proceeds:</span>
              <span className="text-emerald-300 font-bold">{channelMatrix.fbLocal.netProceeds > 0 ? `$${channelMatrix.fbLocal.netProceeds.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-slate-400">Floor / vs eBay:</span>
              <span className="text-amber-300">
                {channelMatrix.fbLocal.floorPrice > 0 ? `$${channelMatrix.fbLocal.floorPrice.toFixed(2)}` : '--'}
                {' / '}
                {channelMatrix.fbLocal.extraVsEbay >= 0 ? `+$${channelMatrix.fbLocal.extraVsEbay.toFixed(2)}` : `-$${Math.abs(channelMatrix.fbLocal.extraVsEbay).toFixed(2)}`}
              </span>
            </div>
          </div>

          <div className="p-2.5 rounded-lg bg-slate-950 border border-sky-500/30 space-y-1">
            <div className="text-[10px] font-sans font-bold uppercase text-sky-300">FB Shipped (5% Fee)</div>
            <div className="flex justify-between">
              <span className="text-slate-400">Ask:</span>
              <span className="text-sky-200 font-bold">{channelMatrix.fbShipped.listPrice > 0 ? `$${channelMatrix.fbShipped.listPrice.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-400">5% + Label:</span>
              <span className="text-rose-300">{channelMatrix.fbShipped.feesAndShip > 0 ? `-$${channelMatrix.fbShipped.feesAndShip.toFixed(2)}` : '$0.00'}</span>
            </div>
            <div className="flex justify-between pt-1 border-t border-slate-800">
              <span className="text-slate-400">Net Proceeds:</span>
              <span className="text-sky-200 font-bold">{channelMatrix.fbShipped.netProceeds > 0 ? `$${channelMatrix.fbShipped.netProceeds.toFixed(2)}` : '--'}</span>
            </div>
            <div className="flex justify-between text-[11px]">
              <span className="text-slate-400">Floor / vs eBay:</span>
              <span className="text-amber-300">
                {channelMatrix.fbShipped.floorPrice > 0 ? `$${channelMatrix.fbShipped.floorPrice.toFixed(2)}` : '--'}
                {' / '}
                {channelMatrix.fbShipped.extraVsEbay >= 0 ? `+$${channelMatrix.fbShipped.extraVsEbay.toFixed(2)}` : `-$${Math.abs(channelMatrix.fbShipped.extraVsEbay).toFixed(2)}`}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Custom FB Ask ($):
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
              Use Local Target (${pricing.suggestedLocalPrice})
            </button>
          )}
          <span className="text-[11px] text-slate-400 ml-auto font-mono">
            Min Local Floor: ${pricing.minimumAcceptablePrice > 0 ? pricing.minimumAcceptablePrice.toFixed(2) : '--'}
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
            <div className="flex items-center gap-2">
              {onOpenAiTitleSuggestions && (
                <button
                  type="button"
                  onClick={onOpenAiTitleSuggestions}
                  className="text-[11px] text-amber-300 hover:text-amber-200 flex items-center gap-1 font-semibold bg-amber-500/15 hover:bg-amber-500/25 px-2 py-0.5 rounded border border-amber-500/30 cursor-pointer"
                  title="Open Regenerate with AI (Title suggestions)"
                >
                  <Sparkles className="w-3 h-3" />
                  <span>AI Title Ideas</span>
                </button>
              )}
              {hasCustomTitle && onResetCustomTitle && (
                <button
                  type="button"
                  onClick={onResetCustomTitle}
                  className="text-[11px] text-slate-400 hover:text-slate-200 flex items-center gap-1 font-semibold cursor-pointer"
                  title="Reset to default Facebook title"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onCopy(curFacebook.title, 'fb_title', 'Copied Facebook Marketplace title.')}
                className="text-xs text-amber-400 hover:text-amber-300 flex items-center gap-1 font-bold cursor-pointer"
              >
                {copiedField === 'fb_title' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedField === 'fb_title' ? 'Copied!' : 'Copy Title'}</span>
              </button>
            </div>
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
