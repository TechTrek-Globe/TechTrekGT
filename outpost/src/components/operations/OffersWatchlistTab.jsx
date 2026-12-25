import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { Tag, ExternalLink, Loader2, AlertTriangle, CheckCircle2, Plus } from 'lucide-react';
import { getOperationsOffers, createOperationsOffer, updateOperationsOffer } from '../../utils/auctionApi';
import { computeFeeBreakdown } from '../../utils/feeEngine';
import { getItemFloorMetrics, formatOfferDropdownLabel } from '../../utils/pricingMetrics';
import { fmtCurrency, fmtPct } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';

export function OffersWatchlistTab({ items = [], refreshTick = 0 }) {
  const [offers, setOffers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [saving, setSaving] = useState(false);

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
      if (reqId === reqIdRef.current) setOffers(res.offers || []);
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Failed to load offers.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOffers();
  }, [loadOffers, refreshTick]);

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
      setBanner('Offer logged locally for floor tracking. Respond to the buyer in eBay Seller Hub.');
      await loadOffers();
    } catch (err) {
      setError(err?.message || 'Failed to log offer.');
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
      setError(err?.message || 'Failed to update offer status.');
    }
  };

  return (
    <div className="space-y-4 pb-8">
      {/* Honest eBay API Limitation Notice */}
      <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-700/80 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 break-words">
          <strong className="text-white">eBay Best Offer API limitation:</strong> eBay provides no modern REST API for buyer Best Offers, and automated accept/counter/decline is disabled. Seller-initiated watcher offers (<code className="text-amber-300">sell.negotiation.readonly</code>) are deferred to Phase 3B.
        </div>
        <a
          href="https://www.ebay.com/sh/lst/active?status=ACTIVE"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 text-slate-100 font-semibold whitespace-nowrap"
        >
          <span>Seller Hub Active</span>
          <ExternalLink className="w-3 h-3" />
        </a>
      </div>

      {/* Floor Check & Manual Offer Form */}
      <form onSubmit={handleLogOffer} className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
        <h3 className="text-sm font-black text-white flex items-center gap-1.5">
          <Plus className="w-4 h-4 text-amber-400" />
          Log Buyer Offer / Floor Check
        </h3>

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
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Buyer Handle</label>
            <input
              type="text"
              value={buyerHandle}
              onChange={e => setBuyerHandle(e.target.value)}
              placeholder="buyer_user"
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
              Log Offer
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
              {liveFloorCheck.belowFloor ? 'Below floor price!' : 'At or above floor price'}
            </span>
            <span className="font-mono">
              {liveFloorCheck.listPrice > 0 ? `List ${fmtCurrency(liveFloorCheck.listPrice)} | ` : ''}Floor {fmtCurrency(liveFloorCheck.floorVal)} | Net Proceeds {fmtCurrency(liveFloorCheck.netProceeds)} | Net Profit {fmtCurrency(liveFloorCheck.netProfit)} ({fmtPct(liveFloorCheck.marginPct)})
            </span>
          </div>
        )}
      </form>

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

      {/* Tracked Offers List */}
      {loading ? (
        <div className="p-8 text-center text-slate-300 text-xs flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
          <span>Loading tracked offers...</span>
        </div>
      ) : offers.length === 0 ? (
        <div className="p-8 text-center rounded-2xl border border-slate-800 bg-slate-900/50 text-slate-300 text-xs">
          <Tag className="w-6 h-6 text-slate-400 mx-auto mb-2" />
          No tracked buyer offers yet. Log an incoming offer above to run an instant floor check.
        </div>
      ) : (
        <div className="space-y-2.5">
          {offers.map(o => (
            <div key={o.id} className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold uppercase border ${
                    o.status === 'open'
                      ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                      : o.status === 'accepted'
                        ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                        : 'bg-slate-800 text-slate-300 border-slate-700'
                  }`}>
                    {o.status}
                  </span>
                  <span className="font-mono font-bold text-white text-sm">{fmtCurrency(o.offer_price)}</span>
                  {o.below_floor && (
                    <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-red-500/15 text-red-200 border border-red-500/35">
                      Below Floor ({fmtCurrency(o.floor_price_snapshot)})
                    </span>
                  )}
                </div>
                <div className="text-xs font-semibold text-slate-200 break-words">{o.title_snapshot || o.sku || 'Unlinked Offer'}</div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-300">
                  {o.list_price_snapshot != null && Number(o.list_price_snapshot) > 0 && (
                    <span>List: <strong className="font-mono text-slate-100">{fmtCurrency(o.list_price_snapshot)}</strong></span>
                  )}
                  {o.floor_price_snapshot != null && Number(o.floor_price_snapshot) > 0 && (
                    <span>Floor: <strong className="font-mono text-cyan-300">{fmtCurrency(o.floor_price_snapshot)}</strong></span>
                  )}
                  {o.buyer_handle && <span>Buyer: <strong>{o.buyer_handle}</strong></span>}
                  {o.estimated_net_profit != null && <span>Est. Profit: <strong className="font-mono">{fmtCurrency(o.estimated_net_profit)}</strong></span>}
                  {o.expires_at && <span>Expires: <strong className="text-amber-200">{formatEasternDateTime(o.expires_at)}</strong></span>}
                  {o.notes && <span className="text-slate-400">{o.notes}</span>}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                <select
                  value={o.status}
                  onChange={e => handleStatusChange(o.id, e.target.value)}
                  className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-100"
                  aria-label="Update offer status"
                >
                  <option value="open">Open</option>
                  <option value="accepted">Accepted</option>
                  <option value="declined">Declined</option>
                  <option value="countered">Countered</option>
                  <option value="expired">Expired</option>
                  <option value="withdrawn">Withdrawn</option>
                </select>
                <a
                  href={o.seller_hub_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap"
                >
                  <span>Seller Hub</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
