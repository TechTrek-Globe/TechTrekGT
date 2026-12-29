import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Tag, ExternalLink, Loader2, AlertTriangle, CheckCircle2,
  Plus, RefreshCw, ChevronDown, ChevronUp, X, Info
} from 'lucide-react';
import {
  getOperationsOffers,
  createOperationsOffer,
  updateOperationsOffer,
  syncOperationsOffers,
  previewOperationsOffer,
  applyOperationsOffer
} from '../../utils/auctionApi';
import { computeFeeBreakdown } from '../../utils/feeEngine';
import { getItemFloorMetrics, formatOfferDropdownLabel } from '../../utils/pricingMetrics';
import { fmtCurrency, fmtPct } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';

const STATUS_LABELS = Object.freeze({
  open: 'Needs reply',
  countered: 'Counter sent',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'Expired',
  withdrawn: 'Withdrawn'
});

const STATUS_BADGE_CLASSES = Object.freeze({
  open: 'bg-amber-500/20 text-amber-200 border-amber-500/40',
  countered: 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35',
  accepted: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35',
  declined: 'bg-slate-800 text-slate-300 border-slate-700',
  expired: 'bg-slate-800 text-slate-300 border-slate-700',
  withdrawn: 'bg-slate-800 text-slate-300 border-slate-700'
});

const COUNTER_MESSAGE_PRESETS = Object.freeze([
  'Thanks for your offer! Here is the best price I can do.',
  'Appreciate the interest - meeting you partway here.',
  'Best price I can offer with shipping included.'
]);

function getStatusLabel(status) {
  return STATUS_LABELS[status] || 'Tracked';
}

function getStatusBadgeClass(status) {
  return STATUS_BADGE_CLASSES[status] || 'bg-slate-800 text-slate-300 border-slate-700';
}

function navigateToSettings() {
  if (typeof window === 'undefined') return;
  const target = '/outpost/settings';
  if (window.location.pathname !== target) {
    window.history.pushState({}, '', target);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }
}

function ProfitFloorChip({ offer }) {
  if (offer.estimated_net_profit == null) return null;
  const profit = Number(offer.estimated_net_profit);
  const below = Boolean(offer.below_floor);
  if (below) {
    const label = profit < 0
      ? `${fmtCurrency(Math.abs(profit))} loss - below floor`
      : `${fmtCurrency(profit)} profit - below floor`;
    return (
      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-500/15 text-red-200 border border-red-500/35">
        {label}
      </span>
    );
  }
  return (
    <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
      {fmtCurrency(profit)} profit
    </span>
  );
}

function OfferPreviewModal({ offer, initialAction, onClose, onApplied }) {
  const [action] = useState(initialAction);
  const [counterPrice, setCounterPrice] = useState(
    initialAction === 'counter' ? String(Number(offer.offer_price || 0).toFixed(2)) : ''
  );
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [modalError, setModalError] = useState('');
  const submittingRef = useRef(false);

  const loadPreview = useCallback(async (overridePrice, overrideMsg) => {
    setLoadingPreview(true);
    setModalError('');
    try {
      const payload = {
        offer_id: offer.id,
        action,
        message: overrideMsg !== undefined ? overrideMsg : message
      };
      if (action === 'counter') {
        const parsed = parseFloat(overridePrice !== undefined ? overridePrice : counterPrice);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          setPreview(null);
          setModalError('Enter a valid counter price greater than $0.00.');
          return;
        }
        payload.counter_price = parsed;
      }
      const res = await previewOperationsOffer(payload);
      setPreview(res);
    } catch (e) {
      setPreview(null);
      setModalError(e?.message || 'Could not load preview right now.');
    } finally {
      setLoadingPreview(false);
    }
  }, [offer.id, action, counterPrice, message]);

  useEffect(() => {
    loadPreview();
    // Load initial preview once on modal open
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offer.id, action]);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !submittingRef.current) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleConfirm = async () => {
    if (submittingRef.current || !preview?.preview_token) return;
    submittingRef.current = true;
    setSubmitting(true);
    setModalError('');
    try {
      const idempotencyKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await applyOperationsOffer({
        preview_token: preview.preview_token,
        confirmed: true,
        idempotency_key: idempotencyKey,
        message
      });
      onApplied(res);
    } catch (e) {
      setModalError(e?.message || 'Could not send your response right now. Nothing was changed.');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const titleText = action === 'accept'
    ? 'Preview: Accept buyer offer'
    : action === 'counter'
      ? 'Preview: Send counteroffer'
      : 'Preview: Decline buyer offer';

  const fin = preview?.financials || null;
  const sellingFeeTotal = fin?.item_linked
    ? Number(fin.ebay_selling_fee || 0) + Number(fin.platform_flat_fee || 0)
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={titleText}
    >
      <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden max-h-[90vh] flex flex-col">
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2">
          <h3 className="text-sm font-black text-white">{titleText}</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="text-slate-400 hover:text-white p-1 cursor-pointer disabled:opacity-50"
            aria-label="Close preview"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto text-xs">
          <div className="text-slate-200 font-semibold break-words">
            {offer.title_snapshot || offer.sku || 'Saved offer'}
          </div>

          {action === 'counter' && (
            <div className="space-y-2 rounded-xl bg-slate-950/70 border border-slate-800 p-3">
              <div className="flex flex-wrap items-end gap-2">
                <div className="flex-1 min-w-[140px]">
                  <label className="block text-[11px] font-semibold text-slate-300 mb-1">
                    Counter price ($)
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    value={counterPrice}
                    onChange={e => {
                      setCounterPrice(e.target.value.replace(/[^0-9.]/g, ''));
                      setPreview(null);
                    }}
                    placeholder="0.00"
                    className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => loadPreview(counterPrice, message)}
                  disabled={loadingPreview || submitting}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white border border-slate-600 cursor-pointer disabled:opacity-50"
                >
                  Preview counter
                </button>
              </div>

              <div className="space-y-1.5">
                <label className="block text-[11px] font-semibold text-slate-300">
                  Optional note to buyer
                </label>
                <input
                  type="text"
                  maxLength={250}
                  value={message}
                  onChange={e => {
                    setMessage(e.target.value);
                    setPreview(null);
                  }}
                  placeholder="Optional message (up to 250 characters)"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white"
                />
                <div className="flex flex-wrap gap-1.5">
                  {COUNTER_MESSAGE_PRESETS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        setMessage(preset);
                        setPreview(null);
                      }}
                      className="px-2 py-0.5 rounded-full text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {loadingPreview && (
            <div className="p-6 text-center text-slate-300 flex flex-col items-center gap-2">
              <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
              <span>Calculating payout and fees...</span>
            </div>
          )}

          {modalError && (
            <div className="p-3 rounded-xl bg-red-950/40 border border-red-500/40 text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
              <span>{modalError}</span>
            </div>
          )}

          {preview && !loadingPreview && (
            <div className="space-y-3">
              {fin?.below_floor && (
                <div className="p-3 rounded-xl bg-red-950/50 border border-red-500/50 text-red-100 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0" />
                    <span>Below your break-even floor</span>
                  </div>
                  <p className="text-[11px] text-red-200">{preview.impact_summary}</p>
                </div>
              )}

              {!fin?.below_floor && preview.warning_badge && (
                <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-500/40 text-amber-200 flex items-start gap-2">
                  <Info className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                  <span>{preview.impact_summary}</span>
                </div>
              )}

              {!fin?.below_floor && !preview.warning_badge && (
                <div className="p-3 rounded-xl bg-emerald-950/35 border border-emerald-500/35 text-emerald-200">
                  {preview.impact_summary}
                </div>
              )}

              {fin && (
                <div className="rounded-xl bg-slate-950/80 border border-slate-800 divide-y divide-slate-800/80 font-mono text-[11px]">
                  <div className="flex justify-between px-3 py-1.5 text-slate-200">
                    <span className="font-sans">Offer / counter price</span>
                    <span>{fmtCurrency(fin.gross_item_price)}</span>
                  </div>
                  {fin.item_linked && (
                    <>
                      <div className="flex justify-between px-3 py-1.5 text-slate-300">
                        <span className="font-sans">Buyer shipping paid</span>
                        <span>{fmtCurrency(fin.buyer_shipping_paid)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-white font-bold">
                        <span className="font-sans">Gross sale total</span>
                        <span>{fmtCurrency(fin.gross_sale_total)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-red-300">
                        <span className="font-sans">eBay selling fee</span>
                        <span>-{fmtCurrency(sellingFeeTotal)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-red-300">
                        <span className="font-sans">Promoted ad fee</span>
                        <span>-{fmtCurrency(fin.promoted_ad_fee)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-red-300">
                        <span className="font-sans">Shipping label estimate</span>
                        <span>-{fmtCurrency(fin.shipping_label_estimate)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-white font-bold">
                        <span className="font-sans">Estimated payout</span>
                        <span>{fmtCurrency(fin.net_proceeds)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-slate-300">
                        <span className="font-sans">Item cost</span>
                        <span>-{fmtCurrency(fin.cogs_landed_cost)}</span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 font-bold">
                        <span className="font-sans text-slate-200">Estimated profit</span>
                        <span className={Number(fin.net_profit) >= 0 ? 'text-emerald-300' : 'text-red-300'}>
                          {fmtCurrency(fin.net_profit)}
                        </span>
                      </div>
                      <div className="flex justify-between px-3 py-1.5 text-cyan-300">
                        <span className="font-sans">Break-even floor</span>
                        <span>{fmtCurrency(fin.break_even_floor)}</span>
                      </div>
                    </>
                  )}
                </div>
              )}

              <div className="text-[11px] text-slate-300 px-1">
                {action === 'accept'
                  ? 'Cost to accept: $0.00 now. Estimated selling fees above apply when the buyer pays.'
                  : 'Cost to send this response: $0.00'}
              </div>
            </div>
          )}
        </div>

        <div className="px-4 py-3 border-t border-slate-800 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={submitting || loadingPreview || !preview?.preview_token}
            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>Confirm &amp; send to eBay</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function OffersWatchlistTab({ items = [], refreshTick = 0 }) {
  const [offers, setOffers] = useState([]);
  const [eligibleWatcherItems, setEligibleWatcherItems] = useState([]);
  const [capabilities, setCapabilities] = useState({ offers: false, watcher_offers: false, watcher_offers_read: false, actions_enabled: false });
  const [loading, setLoading] = useState(true);
  const [checkingEbay, setCheckingEbay] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [saving, setSaving] = useState(false);
  const [showLogForm, setShowLogForm] = useState(false);
  const [showEligibleWatchers, setShowEligibleWatchers] = useState(false);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [previewTarget, setPreviewTarget] = useState(null);

  const [selectedItemId, setSelectedItemId] = useState('');
  const [offerPrice, setOfferPrice] = useState('');
  const [buyerHandle, setBuyerHandle] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [notes, setNotes] = useState('');
  const reqIdRef = useRef(0);

  const listedItems = useMemo(
    () => (items || []).filter(it => it.status === 'Listed' && !it.bundle_parent_id),
    [items]
  );

  const selectedItem = useMemo(
    () => listedItems.find(it => it.id === selectedItemId) || null,
    [listedItems, selectedItemId]
  );

  const liveFloorCheck = useMemo(() => {
    const price = parseFloat(offerPrice);
    if (!selectedItem || !Number.isFinite(price) || price <= 0) return null;
    const canonical = getItemFloorMetrics(selectedItem);
    const b = computeFeeBreakdown({
      sellPrice: price,
      cogs: canonical.landedCost,
      platform_fee_pct: selectedItem.platform_fee_pct,
      platform_flat_fee: selectedItem.platform_flat_fee,
      ebay_promoted_rate: selectedItem.ebay_promoted_rate ?? selectedItem.boost_pct ?? 0,
      buyer_shipping_cost: selectedItem.buyer_shipping_cost ?? 0,
      est_shipping_cost: selectedItem.est_shipping_cost ?? 0
    });
    const floorVal = canonical.breakEvenFloor > 0 ? canonical.breakEvenFloor : (b.breakEvenFloor || 0);
    return {
      ...b,
      listPrice: canonical.listPrice,
      floorVal,
      belowFloor: floorVal > 0 && price < floorVal
    };
  }, [selectedItem, offerPrice]);

  const loadOffers = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsOffers();
      if (reqId === reqIdRef.current) {
        setOffers(res.offers || []);
        if (Array.isArray(res.eligible_watcher_items)) {
          setEligibleWatcherItems(res.eligible_watcher_items);
        }
        if (res.capabilities) {
          setCapabilities(res.capabilities);
        }
      }
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Could not load offers.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOffers();
  }, [loadOffers, refreshTick]);

  const handleCheckEbayOffers = async () => {
    setCheckingEbay(true);
    setError('');
    setBanner('');
    try {
      const res = await syncOperationsOffers();
      if (Array.isArray(res.offers)) setOffers(res.offers);
      if (Array.isArray(res.eligible_watcher_items)) setEligibleWatcherItems(res.eligible_watcher_items);
      if (res.capabilities) setCapabilities(res.capabilities);
      if (res.message) setBanner(res.message);
    } catch (e) {
      setError(e?.message || 'Could not check eBay offers right now.');
    } finally {
      setCheckingEbay(false);
    }
  };

  const handleLogOffer = async (e) => {
    e.preventDefault();
    const price = parseFloat(offerPrice);
    if (!Number.isFinite(price) || price <= 0) {
      setError('Enter a valid offer price greater than $0.00.');
      return;
    }
    setSaving(true);
    setError('');
    setBanner('');
    try {
      await createOperationsOffer({
        item_id: selectedItemId || undefined,
        offer_price: price,
        buyer_handle: buyerHandle.trim() || undefined,
        expires_at: expiresAt ? new Date(expiresAt).toISOString() : undefined,
        notes: notes.trim() || undefined
      });
      setOfferPrice('');
      setBuyerHandle('');
      setExpiresAt('');
      setNotes('');
      setBanner('Offer saved locally for floor tracking. Respond to the buyer in eBay Seller Hub.');
      await loadOffers();
    } catch (err) {
      setError(err?.message || 'Could not save offer.');
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (offerId, nextStatus) => {
    setError('');
    try {
      await updateOperationsOffer(offerId, { status: nextStatus });
      await loadOffers();
    } catch (err) {
      setError(err?.message || 'Could not update offer status.');
    }
  };

  const incomingOffers = useMemo(
    () => offers.filter(o => o.status === 'open' && o.direction !== 'outbound'),
    [offers]
  );
  const pendingCounters = useMemo(
    () => offers.filter(o => o.status === 'countered' || (o.status === 'open' && o.direction === 'outbound')),
    [offers]
  );
  const historyOffers = useMemo(
    () => offers.filter(o => o.status !== 'open' && o.status !== 'countered'),
    [offers]
  );
  const visibleHistory = showAllHistory ? historyOffers : historyOffers.slice(0, 5);
  const canSendLive = Boolean(capabilities.offers && capabilities.actions_enabled);
  const canCheckEbay = Boolean(capabilities.offers || capabilities.watcher_offers_read);

  const renderOfferRow = (o, { showResponseButtons = false } = {}) => (
    <div key={o.id} className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${getStatusBadgeClass(o.status)}`}>
            {getStatusLabel(o.status)}
          </span>
          <span className="font-mono font-bold text-white text-sm">{fmtCurrency(o.offer_price)}</span>
          <ProfitFloorChip offer={o} />
        </div>
        <div className="text-xs font-semibold text-slate-200 break-words">
          {o.title_snapshot || o.sku || 'Saved offer'}
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-300">
          {o.list_price_snapshot != null && Number(o.list_price_snapshot) > 0 && (
            <span>List: <strong className="font-mono text-slate-100">{fmtCurrency(o.list_price_snapshot)}</strong></span>
          )}
          {o.floor_price_snapshot != null && Number(o.floor_price_snapshot) > 0 && (
            <span>Floor: <strong className="font-mono text-cyan-300">{fmtCurrency(o.floor_price_snapshot)}</strong></span>
          )}
          {o.buyer_handle && <span>Buyer: <strong>{o.buyer_handle}</strong></span>}
          {o.expires_at && <span>Expires: <strong className="text-amber-200">{formatEasternDateTime(o.expires_at)}</strong></span>}
          {o.notes && <span className="text-slate-400">{o.notes}</span>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
        {showResponseButtons && canSendLive && (
          <>
            <button
              type="button"
              onClick={() => setPreviewTarget({ offer: o, action: 'accept' })}
              className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 cursor-pointer"
            >
              Accept
            </button>
            <button
              type="button"
              onClick={() => setPreviewTarget({ offer: o, action: 'counter' })}
              className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-500/40 cursor-pointer"
            >
              Counter
            </button>
            <button
              type="button"
              onClick={() => setPreviewTarget({ offer: o, action: 'decline' })}
              className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
            >
              Decline
            </button>
          </>
        )}
        <select
          value={o.status}
          onChange={e => handleStatusChange(o.id, e.target.value)}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
          aria-label="Update offer status"
        >
          <option value="open">Needs reply</option>
          <option value="countered">Counter sent</option>
          <option value="accepted">Accepted</option>
          <option value="declined">Declined</option>
          <option value="expired">Expired</option>
          <option value="withdrawn">Withdrawn</option>
        </select>
        <a
          href={o.seller_hub_url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap"
        >
          <span>Open Seller Hub</span>
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>
    </div>
  );

  return (
    <div className="space-y-4 pb-8">
      {/* One-line Plain-English Header */}
      <div className="p-3.5 rounded-2xl bg-slate-900/80 border border-slate-800 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 break-words">
          <strong className="text-white">Buyer Offers</strong> - Review offers from buyers, check your profit before responding, and send your reply to eBay. Viewing, countering, or declining costs <strong className="text-white">$0.00</strong>; exact selling fees are previewed before you accept.
        </div>
        <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
          <button
            type="button"
            onClick={handleCheckEbayOffers}
            disabled={checkingEbay || !canCheckEbay}
            title={!canCheckEbay ? 'Available after updating eBay permissions.' : 'Check eBay for updated buyer offers'}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 whitespace-nowrap disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingEbay ? 'animate-spin' : ''}`} />
            <span>Check eBay offers</span>
          </button>
          <a
            href="https://www.ebay.com/sh/lst/active?status=ACTIVE"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-semibold whitespace-nowrap"
          >
            <span>Open Seller Hub</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </div>

      {/* Calm Permission Notice */}
      {!capabilities.offers && (
        <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-700/80 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Info className="w-4 h-4 text-cyan-400 flex-shrink-0" />
            <span>Available after updating eBay permissions. Your saved offers below remain available to review.</span>
          </div>
          <button
            type="button"
            onClick={navigateToSettings}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 whitespace-nowrap cursor-pointer"
          >
            Open Settings
          </button>
        </div>
      )}

      {banner && (
        <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span>{banner}</span>
        </div>
      )}
      {error && (
        <div className="p-3 rounded-xl bg-red-950/40 border border-red-500/35 text-red-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="p-8 text-center text-slate-300 text-xs flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
          <span>Loading saved offers...</span>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Section 1: Incoming buyer offers */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-black uppercase tracking-wider text-amber-300">
                Incoming buyer offers ({incomingOffers.length})
              </h3>
            </div>
            {incomingOffers.length === 0 ? (
              <div className="p-5 text-center rounded-2xl border border-slate-800 bg-slate-900/50 text-slate-300 text-xs">
                <Tag className="w-5 h-5 text-slate-400 mx-auto mb-1.5" />
                No buyer offers need a reply right now.
              </div>
            ) : (
              <div className="space-y-2">
                {incomingOffers.map(o => renderOfferRow(o, { showResponseButtons: true }))}
              </div>
            )}
          </section>

          {/* Section 2: Pending counters */}
          <section className="space-y-2">
            <h3 className="text-xs font-black uppercase tracking-wider text-cyan-300">
              Pending counters ({pendingCounters.length})
            </h3>
            {pendingCounters.length === 0 ? (
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-900/40 text-slate-400 text-xs">
                No counteroffers waiting on buyers.
              </div>
            ) : (
              <div className="space-y-2">
                {pendingCounters.map(o => renderOfferRow(o))}
              </div>
            )}
          </section>

          {/* Section 3: Watch & history */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-black uppercase tracking-wider text-slate-300">
                Watch &amp; history ({historyOffers.length})
              </h3>
              {historyOffers.length > 5 && (
                <button
                  type="button"
                  onClick={() => setShowAllHistory(v => !v)}
                  className="inline-flex items-center gap-1 text-xs font-semibold text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  <span>{showAllHistory ? 'Show fewer' : `Show all ${historyOffers.length}`}</span>
                  {showAllHistory ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
            {historyOffers.length === 0 ? (
              <div className="p-4 rounded-xl border border-slate-800 bg-slate-900/40 text-slate-400 text-xs">
                No past offers saved yet.
              </div>
            ) : (
              <div className="space-y-2">
                {visibleHistory.map(o => renderOfferRow(o))}
              </div>
            )}
          </section>

          {/* Collapsible Eligible Watcher Offers Sub-Section (inside Offers tab) */}
          <section className="rounded-2xl bg-slate-900/70 border border-slate-800 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowEligibleWatchers(v => !v)}
              className="w-full px-4 py-3 flex items-center justify-between text-left text-xs font-black uppercase tracking-wider text-slate-200 cursor-pointer hover:bg-slate-800/40"
            >
              <span>Eligible for watcher offer ({eligibleWatcherItems.length})</span>
              {showEligibleWatchers ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
            </button>

            {showEligibleWatchers && (
              <div className="px-4 pb-4 pt-3 border-t border-slate-800 space-y-2 text-xs">
                <div className="text-[11px] text-slate-300">
                  Sending offers to watchers is not available yet. You can review eligible listings below and send offers in eBay Seller Hub.
                </div>
                {eligibleWatcherItems.length === 0 ? (
                  <div className="p-3 rounded-xl border border-slate-800 bg-slate-950/50 text-slate-400">
                    No eligible listings cached yet. Use Check eBay offers to refresh.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {eligibleWatcherItems.map(item => (
                      <div
                        key={item.ebay_listing_id}
                        className="rounded-xl p-3 bg-slate-950/60 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="font-semibold text-slate-100 break-words">
                            {item.title || `Listing ${item.ebay_listing_id}`}
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-300">
                            {item.list_price != null && (
                              <span>List: <strong className="font-mono text-slate-100">{fmtCurrency(item.list_price)}</strong></span>
                            )}
                            {item.interested_count != null && (
                              <span>Watchers: <strong className="font-mono text-amber-200">{item.interested_count}</strong></span>
                            )}
                            {item.min_discount_pct != null && (
                              <span>Min discount: <strong className="font-mono text-cyan-300">{item.min_discount_pct}%</strong></span>
                            )}
                          </div>
                        </div>
                        <a
                          href={item.seller_hub_url || 'https://www.ebay.com/sh/lst/active?status=ACTIVE'}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap flex-shrink-0"
                        >
                          <span>Open Seller Hub</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Collapsible Manual Floor Check Form */}
      <div className="rounded-2xl bg-slate-900/70 border border-slate-800 overflow-hidden">
        <button
          type="button"
          onClick={() => setShowLogForm(v => !v)}
          className="w-full px-4 py-3 flex items-center justify-between text-left text-sm font-black text-white cursor-pointer hover:bg-slate-800/40"
        >
          <span className="flex items-center gap-1.5">
            <Plus className="w-4 h-4 text-amber-400" />
            <span>Log offer for floor check</span>
          </span>
          {showLogForm ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
        </button>

        {showLogForm && (
          <form onSubmit={handleLogOffer} className="px-4 pb-4 space-y-3 border-t border-slate-800 pt-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Listed Item</label>
                <select
                  value={selectedItemId}
                  onChange={e => setSelectedItemId(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
                >
                  <option value="">Select listed item (optional)...</option>
                  {listedItems.map(it => (
                    <option key={it.id} value={it.id}>
                      {formatOfferDropdownLabel(it)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Offer Price ($)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={offerPrice}
                  onChange={e => setOfferPrice(e.target.value.replace(/[^0-9.]/g, ''))}
                  placeholder="0.00"
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs font-mono text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Buyer name</label>
                <input
                  type="text"
                  value={buyerHandle}
                  onChange={e => setBuyerHandle(e.target.value)}
                  placeholder="Buyer name"
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Expires At (local)</label>
                <input
                  type="datetime-local"
                  value={expiresAt}
                  onChange={e => setExpiresAt(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
                />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-semibold text-slate-300 mb-1">Notes</label>
                <input
                  type="text"
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                  placeholder="Counter target or buyer note"
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
                />
              </div>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={saving}
                  className="w-full px-3 py-2 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
                >
                  {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Save offer</span>
                </button>
              </div>
            </div>

            {liveFloorCheck && (
              <div className={`p-3 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ${
                liveFloorCheck.belowFloor
                  ? 'bg-red-950/40 border-red-500/40 text-red-200'
                  : 'bg-emerald-950/35 border-emerald-500/35 text-emerald-200'
              }`}>
                <span className="font-bold">
                  {liveFloorCheck.belowFloor ? 'Below your break-even floor' : 'At or above break-even floor'}
                </span>
                <span className="font-mono">
                  {liveFloorCheck.listPrice > 0 ? `List ${fmtCurrency(liveFloorCheck.listPrice)} | ` : ''}Floor {fmtCurrency(liveFloorCheck.floorVal)} | Net Proceeds {fmtCurrency(liveFloorCheck.netProceeds)} | Net Profit {fmtCurrency(liveFloorCheck.netProfit)} ({fmtPct(liveFloorCheck.marginPct)})
                </span>
              </div>
            )}
          </form>
        )}
      </div>

      {previewTarget && (
        <OfferPreviewModal
          offer={previewTarget.offer}
          initialAction={previewTarget.action}
          onClose={() => setPreviewTarget(null)}
          onApplied={async (res) => {
            setPreviewTarget(null);
            setBanner(res?.message || 'Offer updated.');
            await loadOffers();
          }}
        />
      )}
    </div>
  );
}
