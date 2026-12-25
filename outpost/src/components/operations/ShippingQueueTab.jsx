import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Truck, ExternalLink, Copy, Check, Loader2, AlertTriangle, Package } from 'lucide-react';
import { getOperationsOrders } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';
import {
  getOrderStatusPresentation,
  formatShippingServiceLabel,
  formatCancelStateLabel,
  formatCarrierLabel
} from '../../utils/orderFormatting';

export function ShippingQueueTab({ refreshTick = 0 }) {
  const [filter, setFilter] = useState('needs_ship');
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedId, setCopiedId] = useState(null);
  const reqIdRef = useRef(0);

  const loadOrders = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsOrders({ status: filter, limit: 100 });
      if (reqId === reqIdRef.current) setOrders(res.orders || []);
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Failed to load orders.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    loadOrders();
  }, [loadOrders, refreshTick]);

  const copyTracking = (tracking) => {
    if (!tracking || typeof navigator === 'undefined') return;
    navigator.clipboard?.writeText(tracking).catch(() => {});
    setCopiedId(tracking);
    setTimeout(() => setCopiedId(null), 1800);
  };

  return (
    <div className="space-y-3 pb-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'needs_ship', label: 'Needs to Ship' },
            { id: 'overdue', label: 'Overdue' },
            { id: 'shipped', label: 'Shipped' },
            { id: 'cancelled', label: 'Cancelled' },
            { id: 'all', label: 'All Orders' }
          ].map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setFilter(t.id)}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                filter === t.id
                  ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                  : 'bg-slate-900 text-slate-300 border-slate-700/80 hover:border-slate-600'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="text-[11px] text-slate-400">
          Label purchasing is handled in eBay Seller Hub.
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-950/40 border border-red-500/35 text-red-200 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="p-10 text-center text-slate-300 text-xs flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
          <span>Loading shipping queue...</span>
        </div>
      ) : orders.length === 0 ? (
        <div className="p-8 text-center rounded-2xl border border-slate-800 bg-slate-900/50 text-slate-300 text-xs">
          <Truck className="w-6 h-6 text-slate-400 mx-auto mb-2" />
          No orders in this filter. Run Pull eBay Operations to refresh order status.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5">
          {orders.map(o => {
            const firstShip = o.shipments?.[0] || null;
            const tracking = firstShip?.tracking_number || null;
            const statusPres = getOrderStatusPresentation(o);
            const cancelLabel = formatCancelStateLabel(o.cancel_state);
            const serviceLabel = formatShippingServiceLabel(o.shipping_service_code);
            const badgeCls = statusPres.tone === 'overdue'
              ? 'bg-red-500/20 text-red-200 border-red-500/40'
              : statusPres.tone === 'due_soon'
                ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                : statusPres.tone === 'fulfilled'
                  ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                  : statusPres.tone === 'cancelled'
                    ? 'bg-red-500/15 text-red-200 border-red-500/35'
                    : 'bg-slate-800 text-slate-300 border-slate-700';

            return (
              <div key={o.id} className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${badgeCls}`}>
                      {statusPres.label}
                    </span>
                    <span className="text-xs font-mono text-slate-200 break-all">{o.ebay_order_id}</span>
                    {cancelLabel && statusPres.tone !== 'cancelled' && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-200 border border-red-500/35">
                        {cancelLabel}
                      </span>
                    )}
                    {!o.sale_id && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                        Unmatched Sale
                      </span>
                    )}
                  </div>

                  <div className="text-sm font-semibold text-white break-words flex items-center gap-1.5">
                    <Package className="w-3.5 h-3.5 text-slate-400 flex-shrink-0" />
                    <span className="min-w-0 break-words">{o.item_name || o.title_snapshot || o.sku || 'eBay Order'}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300">
                    <span>Buyer: <strong className="text-slate-200">{o.buyer_handle || 'n/a'}</strong></span>
                    <span>Gross: <strong className="font-mono text-slate-200">{fmtCurrency(o.gross_item_amount)}</strong></span>
                    {statusPres.showShipBy && o.ship_by_date && (
                      <span>Ship by: <strong className="text-slate-200">{formatEasternDateTime(o.ship_by_date)}</strong></span>
                    )}
                    {statusPres.tone === 'fulfilled' && firstShip?.shipped_date && (
                      <span>Shipped: <strong className="text-emerald-300">{formatEasternDateTime(firstShip.shipped_date)}</strong></span>
                    )}
                    {serviceLabel && (
                      <span className="text-slate-400">{serviceLabel}</span>
                    )}
                  </div>

                  {tracking && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-emerald-300 pt-0.5">
                      <span>{formatCarrierLabel(firstShip?.shipping_carrier_code)}: {tracking}</span>
                      <button
                        type="button"
                        onClick={() => copyTracking(tracking)}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-slate-200 hover:text-white cursor-pointer"
                      >
                        {copiedId === tracking ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{copiedId === tracking ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 flex-shrink-0">
                  <a
                    href={o.seller_hub_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap"
                  >
                    <span>Seller Hub</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
