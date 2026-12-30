import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  Truck,
  ExternalLink,
  Copy,
  Check,
  Loader2,
  AlertTriangle,
  Package,
  RefreshCw,
  CheckCircle2,
  Plus,
  X,
  Info
} from 'lucide-react';
import {
  getOperationsOrders,
  syncOperationsShipping,
  previewOperationsShipping,
  applyOperationsShipping
} from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';
import {
  getOrderStatusPresentation,
  formatShippingServiceLabel,
  formatCancelStateLabel,
  formatCarrierLabel,
  isOrderCancelled,
  isOrderCancelPending,
  isOrderFulfilled
} from '../../utils/orderFormatting';

const PERMISSION_REQUIRED_COPY = 'Available after updating eBay permissions';
const CARRIER_OPTIONS = [
  { value: 'USPS', label: 'USPS' },
  { value: 'UPS', label: 'UPS' },
  { value: 'FEDEX', label: 'FedEx' },
  { value: 'DHL', label: 'DHL' }
];

const SKU_REF_RE = /\bOP-\d{6}-[A-Z0-9]{4}\b/i;
const LOT_INVOICE_REF_RE = /(?:lot|invoice)\s*#?\s*\d{3,}/i;
const ITEM_NUM_REF_RE = /item\s*#\s*\d{5,}/i;
const PREFIX_REF_RE = /^(?:LOT|INV|INVOICE)-?\d{3,}$/i;
const TRACKING_ALLOWED_RE = /^[A-Za-z0-9-]+$/;

function getClientTrackingError(raw) {
  const str = String(raw || '');
  const trimmed = str.trim();
  if (!trimmed) return 'Enter a tracking number.';
  if (
    SKU_REF_RE.test(trimmed) ||
    LOT_INVOICE_REF_RE.test(trimmed) ||
    ITEM_NUM_REF_RE.test(trimmed) ||
    PREFIX_REF_RE.test(trimmed)
  ) {
    return 'Enter the carrier tracking number, not an internal SKU, lot, or invoice number.';
  }
  if (trimmed.length < 6 || trimmed.length > 50) {
    return 'Tracking number must be between 6 and 50 characters.';
  }
  if (!TRACKING_ALLOWED_RE.test(trimmed)) {
    return 'Tracking number may only contain letters, numbers, and hyphens.';
  }
  return '';
}

function getPlainOrderBadge(order, hasTracking) {
  const pres = getOrderStatusPresentation(order);
  if (pres.tone === 'cancelled') {
    return {
      label: isOrderCancelPending(order) ? 'Cancel requested' : 'Cancelled',
      cls: 'bg-red-500/15 text-red-200 border-red-500/35',
      showShipBy: false
    };
  }
  if (isOrderFulfilled(order)) {
    if (!hasTracking) {
      return {
        label: 'Missing tracking',
        cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40',
        showShipBy: false
      };
    }
    return {
      label: 'Shipped',
      cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35',
      showShipBy: false
    };
  }
  if (pres.tone === 'overdue') {
    return {
      label: 'Overdue',
      cls: 'bg-red-500/20 text-red-200 border-red-500/40',
      showShipBy: true
    };
  }
  if (pres.tone === 'due_soon') {
    return {
      label: 'Ship soon',
      cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40',
      showShipBy: true
    };
  }
  return {
    label: 'Needs to ship',
    cls: 'bg-slate-800 text-slate-200 border-slate-700',
    showShipBy: true
  };
}

function TrackingUploadPreviewModal({ isOpen, order, writeGranted, actionsEnabled, onClose, onApplied }) {
  const [carrierCode, setCarrierCode] = useState('USPS');
  const [trackingNumber, setTrackingNumber] = useState('');
  const [shippedDate, setShippedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [preview, setPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!isOpen || !order) return;
    setCarrierCode('USPS');
    setTrackingNumber('');
    setShippedDate(new Date().toISOString().slice(0, 10));
    setPreview(null);
    setError('');
    submittingRef.current = false;
  }, [isOpen, order]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen || !order || typeof document === 'undefined') return null;

  const clientTrackingError = trackingNumber ? getClientTrackingError(trackingNumber) : '';
  const hasCancelPending = isOrderCancelPending(order);

  const handlePreview = async () => {
    const checkErr = getClientTrackingError(trackingNumber);
    if (checkErr) {
      setError(checkErr);
      return;
    }
    setLoadingPreview(true);
    setError('');
    try {
      const res = await previewOperationsShipping({
        order_id: order.id,
        action: 'upload_tracking',
        carrier_code: carrierCode,
        tracking_number: trackingNumber.trim(),
        shipped_date: shippedDate ? `${shippedDate}T12:00:00.000Z` : undefined
      });
      setPreview(res);
    } catch (e) {
      setError(e?.message || 'Could not review this tracking update right now.');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleConfirmSend = async () => {
    if (!preview?.preview_token || submittingRef.current) return;
    submittingRef.current = true;
    setApplying(true);
    setError('');
    try {
      const idemKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `shp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await applyOperationsShipping({
        preview_token: preview.preview_token,
        confirmed: true,
        idempotency_key: idemKey,
        carrier_code: carrierCode,
        tracking_number: trackingNumber.trim()
      });
      onApplied?.(res);
      onClose();
    } catch (e) {
      setError(e?.message || 'Could not send tracking right now. Nothing was changed.');
    } finally {
      submittingRef.current = false;
      setApplying(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="shipping-tracking-modal-title"
    >
      <div className="bg-slate-900 border border-slate-700/80 rounded-t-2xl sm:rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-900/95">
          <div className="flex items-center gap-2 min-w-0">
            <Truck className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <h2 id="shipping-tracking-modal-title" className="text-sm font-black text-white truncate">
              Add tracking to eBay
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
            aria-label="Close tracking modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3 text-xs">
          {!writeGranted && (
            <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/35 text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400" />
              <span>{PERMISSION_REQUIRED_COPY}. You can still finish this in Seller Hub.</span>
            </div>
          )}

          {writeGranted && !actionsEnabled && (
            <div className="p-2.5 rounded-lg bg-slate-800/80 border border-slate-700 text-slate-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400" />
              <span>Sending shipping updates from Outpost is temporarily turned off. Nothing will be sent to eBay.</span>
            </div>
          )}

          {hasCancelPending && (
            <div className="p-2.5 rounded-lg bg-red-950/40 border border-red-500/40 text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-400" />
              <span>This order has a pending cancellation request. Resolve it before adding tracking.</span>
            </div>
          )}

          <div className="space-y-1 text-slate-300">
            <div className="font-mono break-all"><strong className="text-white">Order:</strong> {order.ebay_order_id}</div>
            <div className="break-words"><strong className="text-white">Item:</strong> {order.item_name || order.title_snapshot || order.sku || 'eBay Order'}</div>
            {order.ship_by_date && !isOrderFulfilled(order) && (
              <div><strong className="text-white">Ship by:</strong> {formatEasternDateTime(order.ship_by_date)}</div>
            )}
          </div>

          {!preview ? (
            <div className="space-y-3 pt-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[11px] font-semibold text-slate-300">Carrier</span>
                  <select
                    value={carrierCode}
                    onChange={(e) => setCarrierCode(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 text-xs"
                  >
                    {CARRIER_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] font-semibold text-slate-300">Shipped date</span>
                  <input
                    type="date"
                    value={shippedDate}
                    onChange={(e) => setShippedDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 text-xs"
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[11px] font-semibold text-slate-300">Tracking number</span>
                <input
                  type="text"
                  value={trackingNumber}
                  onChange={(e) => {
                    setTrackingNumber(e.target.value);
                    if (error) setError('');
                  }}
                  placeholder="Enter carrier tracking number"
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 font-mono text-xs"
                  maxLength={50}
                />
                {clientTrackingError && (
                  <span className="text-[11px] text-amber-300 block">{clientTrackingError}</span>
                )}
              </label>

              <div className="text-[11px] text-slate-400">
                Cost to add tracking: $0.00. Your local sales record will not be changed automatically.
              </div>
            </div>
          ) : (
            <div className="p-3 rounded-xl border border-slate-700 bg-slate-950/80 space-y-2">
              {preview.is_overdue && (
                <div className="px-2.5 py-1.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200 font-semibold">
                  This order is past its ship-by deadline.
                </div>
              )}
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
                <span className="text-slate-400">Order number</span>
                <span className="text-right font-mono text-slate-100 break-all">{preview.ebay_order_id}</span>
                <span className="text-slate-400">Carrier</span>
                <span className="text-right text-slate-100">{preview.carrier_label}</span>
                <span className="text-slate-400">Tracking number</span>
                <span className="text-right font-mono text-emerald-300 break-all">{trackingNumber.trim().toUpperCase()}</span>
                <span className="text-slate-400">Cost to add tracking</span>
                <span className="text-right font-mono text-emerald-300">$0.00</span>
              </div>
              <div className="text-[11px] text-slate-300 pt-1 border-t border-slate-800">
                Your local sales record will not be changed automatically.
              </div>
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200">{error}</div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3 border-t border-slate-800 bg-slate-900/95">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
          >
            Cancel
          </button>
          {!preview ? (
            <button
              type="button"
              onClick={handlePreview}
              disabled={loadingPreview || !writeGranted || hasCancelPending || !trackingNumber.trim() || Boolean(clientTrackingError)}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {loadingPreview && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Review tracking</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={handleConfirmSend}
              disabled={applying || !actionsEnabled || !writeGranted}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>Confirm and send tracking</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

export function ShippingQueueTab({
  refreshTick = 0,
  initialOrders = null,
  initialCapabilities = null
}) {
  const [filter, setFilter] = useState('needs_ship');
  const [orders, setOrders] = useState(() => (Array.isArray(initialOrders) ? initialOrders : []));
  const [shippingCaps, setShippingCaps] = useState(() => initialCapabilities || null);
  const [loading, setLoading] = useState(() => !Array.isArray(initialOrders));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState(null);
  const [copiedId, setCopiedId] = useState(null);
  const [trackingOrder, setTrackingOrder] = useState(null);
  const reqIdRef = useRef(0);

  const loadOrders = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsOrders({ status: filter, limit: 100 });
      if (reqId === reqIdRef.current) {
        setOrders(res.orders || []);
        if (res.capabilities?.shipping) setShippingCaps(res.capabilities.shipping);
      }
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Could not load orders.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    if (Array.isArray(initialOrders) && refreshTick === 0 && filter === 'needs_ship') return;
    loadOrders();
  }, [loadOrders, refreshTick, initialOrders, filter]);

  const handleRefreshTracking = async () => {
    setRefreshing(true);
    setError('');
    setBanner(null);
    try {
      const res = await syncOperationsShipping({});
      if (res.capabilities?.shipping) setShippingCaps(res.capabilities.shipping);
      setBanner({
        tone: res.synced ? 'ok' : 'warn',
        text: res.message || (res.synced ? 'Tracking checked on eBay.' : PERMISSION_REQUIRED_COPY)
      });
      await loadOrders();
    } catch (e) {
      setError(e?.message || 'Could not refresh tracking right now.');
    } finally {
      setRefreshing(false);
    }
  };

  const copyTracking = (tracking) => {
    if (!tracking || typeof navigator === 'undefined') return;
    navigator.clipboard?.writeText(tracking).catch(() => {});
    setCopiedId(tracking);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const fulfillmentReadReady = shippingCaps ? Boolean(shippingCaps.fulfillment_read) : true;
  const fulfillmentWriteReady = shippingCaps ? Boolean(shippingCaps.fulfillment_write) : false;
  const shippingLabelsReady = shippingCaps ? Boolean(shippingCaps.shipping_labels) : true;
  const actionsEnabled = shippingCaps ? Boolean(shippingCaps.actions_enabled) : false;
  const missingAnyPermission = shippingCaps ? (!fulfillmentReadReady || !shippingLabelsReady) : false;

  return (
    <div className="space-y-3 pb-8">
      <div className="rounded-xl p-3 bg-slate-900/60 border border-slate-800 space-y-2.5">
        <p className="text-xs text-slate-300 leading-relaxed">
          See orders waiting to ship, refresh tracking, and add tracking numbers to eBay. Checking or adding tracking costs $0.00; label purchases show the exact price before you confirm.
        </p>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              fulfillmentReadReady
                ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                : 'bg-slate-900/70 text-slate-200 border-slate-700/80'
            }`}>
              {fulfillmentReadReady ? <CheckCircle2 className="w-3 h-3" /> : <Info className="w-3 h-3 text-cyan-400" />}
              <span>Order tracking: {fulfillmentReadReady ? 'Ready' : PERMISSION_REQUIRED_COPY}</span>
            </span>

            <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              shippingLabelsReady
                ? 'bg-slate-800 text-slate-200 border-slate-700'
                : 'bg-slate-900/70 text-slate-200 border-slate-700/80'
            }`}>
              {shippingLabelsReady ? <Truck className="w-3 h-3 text-slate-300" /> : <Info className="w-3 h-3 text-cyan-400" />}
              <span>Shipping labels: {shippingLabelsReady ? 'Available in Seller Hub' : PERMISSION_REQUIRED_COPY}</span>
            </span>
          </div>

          <button
            type="button"
            onClick={handleRefreshTracking}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Refreshing...' : 'Refresh tracking'}</span>
          </button>
        </div>

        {missingAnyPermission && (
          <div className="p-2.5 rounded-lg bg-slate-900/70 border border-slate-700/80 text-slate-200 text-xs flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 min-w-0">
              <Info className="w-3.5 h-3.5 text-cyan-400 flex-shrink-0" />
              <span>Some shipping actions are {PERMISSION_REQUIRED_COPY.toLowerCase()}. Saved orders remain ready to view here.</span>
            </span>
            <a
              href="/outpost/settings?tab=integrations"
              className="font-semibold underline underline-offset-2 text-cyan-200 hover:text-white whitespace-nowrap"
            >
              Update permissions in Settings
            </a>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'needs_ship', label: 'Needs to ship' },
            { id: 'overdue', label: 'Overdue' },
            { id: 'shipped', label: 'Shipped' },
            { id: 'cancelled', label: 'Cancelled' },
            { id: 'all', label: 'All orders' }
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

      {banner && (
        <div className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
          banner.tone === 'ok'
            ? 'bg-emerald-950/40 border-emerald-500/35 text-emerald-200'
            : 'bg-amber-950/40 border-amber-500/35 text-amber-200'
        }`}>
          {banner.tone === 'ok'
            ? <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
            : <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />}
          <span>{banner.text}</span>
        </div>
      )}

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
          No orders in this filter. Click Refresh tracking to check order status.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5">
          {orders.map(o => {
            const firstShip = o.shipments?.[0] || null;
            const tracking = firstShip?.tracking_number || null;
            const hasTracking = Boolean(tracking && String(tracking).trim() !== '');
            const badge = getPlainOrderBadge(o, hasTracking);
            const cancelLabel = formatCancelStateLabel(o.cancel_state);
            const serviceLabel = formatShippingServiceLabel(o.shipping_service_code);
            const cancelled = isOrderCancelled(o);
            const cancelPending = isOrderCancelPending(o);
            const canAddTracking = !cancelled && !cancelPending && !hasTracking;

            return (
              <div key={o.id} className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${badge.cls}`}>
                      {badge.label}
                    </span>
                    <span className="text-xs font-mono text-slate-200 break-all">{o.ebay_order_id}</span>
                    {cancelLabel && !cancelled && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-200 border border-red-500/35">
                        {cancelPending ? 'Cancel requested' : cancelLabel}
                      </span>
                    )}
                    {hasTracking && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                        Tracking saved
                      </span>
                    )}
                    {!o.sale_id && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-200 border border-amber-500/35">
                        Unmatched sale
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
                    {badge.showShipBy && o.ship_by_date && (
                      <span>Ship by: <strong className="text-slate-200">{formatEasternDateTime(o.ship_by_date)}</strong></span>
                    )}
                    {isOrderFulfilled(o) && firstShip?.shipped_date && (
                      <span>Shipped: <strong className="text-emerald-300">{formatEasternDateTime(firstShip.shipped_date)}</strong></span>
                    )}
                    {serviceLabel && (
                      <span className="text-slate-400">{serviceLabel}</span>
                    )}
                  </div>

                  {hasTracking && (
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

                <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                  {canAddTracking && (
                    <button
                      type="button"
                      onClick={() => setTrackingOrder(o)}
                      disabled={shippingCaps ? !fulfillmentWriteReady : false}
                      title={shippingCaps && !fulfillmentWriteReady ? PERMISSION_REQUIRED_COPY : 'Add tracking number'}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add tracking</span>
                    </button>
                  )}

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

      <TrackingUploadPreviewModal
        isOpen={Boolean(trackingOrder)}
        order={trackingOrder}
        writeGranted={fulfillmentWriteReady}
        actionsEnabled={actionsEnabled}
        onClose={() => setTrackingOrder(null)}
        onApplied={async (res) => {
          setBanner({
            tone: 'ok',
            text: res?.message || 'Tracking saved and sent to eBay.'
          });
          await loadOrders();
        }}
      />
    </div>
  );
}
