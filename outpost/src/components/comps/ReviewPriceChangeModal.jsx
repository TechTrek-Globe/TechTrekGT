import React, { useState, useEffect, useRef } from 'react';
import { X, ArrowRight, Loader2, ShieldAlert, CheckCircle2, AlertCircle } from 'lucide-react';
import { applyRepricePreviewOrCommit } from '../../utils/auctionApi';

function fmtMoney(val) {
  if (val == null || Number.isNaN(Number(val))) return '-';
  return `$${Number(val).toFixed(2)}`;
}

/**
 * Preview-first reprice modal backed by existing POST /api/items/reprice-apply.
 * Step 1: dry_run: true loads server-computed floor clamp and unified diff.
 * Step 2: Explicit "Apply price change" commits dry_run: false (eBay-first push + D1 + sync_audit).
 */
export function ReviewPriceChangeModal({
  isOpen,
  itemId,
  itemName = '',
  sku = '',
  suggestedPrice,
  onClose,
  onApplied
}) {
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [resultBanner, setResultBanner] = useState(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    if (!isOpen || !itemId || !(Number(suggestedPrice) > 0)) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    setResultBanner(null);
    setPreview(null);

    applyRepricePreviewOrCommit({
      dry_run: true,
      items: [{ id: itemId, suggested_price: Number(suggestedPrice), tier: 'comp_guidance' }]
    })
      .then((res) => {
        if (reqId !== reqIdRef.current) return;
        const row = Array.isArray(res?.results) ? res.results[0] : null;
        if (!row) {
          setError('No preview returned from server.');
        } else if (row.success === false) {
          setError(row.error || 'Item is not eligible for repricing.');
        } else {
          setPreview(row);
        }
      })
      .catch((e) => {
        if (reqId !== reqIdRef.current) return;
        setError(e?.message || 'Failed to load reprice preview.');
      })
      .finally(() => {
        if (reqId === reqIdRef.current) setLoading(false);
      });
  }, [isOpen, itemId, suggestedPrice]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const isBelowFloor = Boolean(
    preview && Number(preview.break_even_floor) > 0 && Number(preview.new_price) < Number(preview.break_even_floor)
  );

  const handleApply = async () => {
    if (!preview || applying || isBelowFloor) return;
    setApplying(true);
    setError('');
    setResultBanner(null);
    try {
      const res = await applyRepricePreviewOrCommit({
        dry_run: false,
        items: [{ id: itemId, suggested_price: Number(preview.new_price), tier: 'comp_guidance' }]
      });
      const row = Array.isArray(res?.results) ? res.results[0] : null;
      if (!row || row.success === false) {
        setError(row?.error || 'Reprice apply failed. Local price was not changed.');
        return;
      }
      setResultBanner({
        type: 'success',
        message: `Price updated from ${fmtMoney(row.old_price)} to ${fmtMoney(row.new_price)}${row.ebay_listing_id ? ' (pushed to eBay and audited).' : ' (saved locally and audited).'}`
      });
      onApplied?.(row);
    } catch (e) {
      setError(e?.message || 'Reprice apply failed.');
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-3">
      <div className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-700/80 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-slate-800 bg-slate-950/60">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-slate-100 truncate">Review price change</h3>
            <p className="text-[11px] text-slate-400 truncate">
              {sku ? `${sku} : ` : ''}{itemName || itemId}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition-colors"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs">
          {loading && (
            <div className="flex items-center gap-2 text-slate-300 py-4 justify-center">
              <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
              <span>Calculating floor-safe diff preview...</span>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-300">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {resultBanner && (
            <div className="flex items-start gap-2 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{resultBanner.message}</span>
            </div>
          )}

          {preview && !loading && (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800">
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">Current</div>
                  <div className="text-sm font-mono font-bold text-slate-200 mt-0.5">{fmtMoney(preview.old_price)}</div>
                </div>
                <div className="flex flex-col items-center justify-center p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30">
                  <ArrowRight className="w-4 h-4 text-amber-400" />
                  <div className="text-[10px] text-amber-300 mt-0.5">
                    {preview.ebay_listing_id ? 'eBay + Outpost' : 'Outpost only'}
                  </div>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-950/70 border border-emerald-500/30">
                  <div className="text-[10px] uppercase tracking-wider text-emerald-400">Proposed</div>
                  <div className="text-sm font-mono font-bold text-emerald-300 mt-0.5">{fmtMoney(preview.new_price)}</div>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Break-even floor (server clamped)</span>
                  <span className="font-mono font-semibold text-slate-200">{fmtMoney(preview.break_even_floor)}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Direction</span>
                  <span className="font-mono text-slate-300">
                    {preview.ebay_listing_id ? 'Outpost -> eBay' : 'Local only'}
                  </span>
                </div>
              </div>

              {isBelowFloor && (
                <div className="flex items-start gap-2 p-2.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-200 text-[11px]" role="alert">
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    Blocked: proposed price ({fmtMoney(preview.new_price)}) is below break-even floor ({fmtMoney(preview.break_even_floor)}).
                  </span>
                </div>
              )}

              {preview.ebay_listing_id && (
                <div className="flex items-start gap-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-200 text-[11px]">
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>
                    eBay-first safeguard: if eBay rejects the update for listing {preview.ebay_listing_id}, your Outpost price stays unchanged.
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-slate-800 bg-slate-950/60">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 transition-colors"
          >
            {resultBanner ? 'Close' : 'Cancel'}
          </button>
          {!resultBanner && (
            <button
              type="button"
              disabled={!preview || applying || loading || isBelowFloor}
              onClick={handleApply}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex items-center gap-1.5"
            >
              {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Apply price change
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
