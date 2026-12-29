import React, { useState, useRef, useEffect } from 'react';
import { CheckSquare, X, Loader2, AlertCircle, AlertTriangle } from 'lucide-react';
import {
  bulkUpdateItems,
  previewOperationsPromotions,
  applyOperationsPromotions
} from '../../utils/auctionApi';
import { PREP_STATUSES, SOURCE_VENDORS } from '../../utils/itemCategories';

const MAX_PROMO_BATCH = 25;

export function BulkActionBar({ selectedIds = [], onClearSelection, onApplied }) {
  const [field, setField] = useState('storage_location');
  const [value, setValue] = useState('');
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [promoPreview, setPromoPreview] = useState(null);
  const [promoIdemKey, setPromoIdemKey] = useState('');
  const applyGuardRef = useRef(false);

  useEffect(() => {
    if (!promoPreview) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !applying) setPromoPreview(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [promoPreview, applying]);

  if (!selectedIds || selectedIds.length === 0) return null;

  const handleApply = async (e) => {
    e.preventDefault();
    if (selectedIds.length === 0) return;
    setError('');
    setStatusMsg('');

    if (field === 'promoted_ad_rate') {
      if (selectedIds.length > MAX_PROMO_BATCH) {
        setError(`Select up to ${MAX_PROMO_BATCH} items at a time for ad rate changes.`);
        return;
      }
      const parsedRate = Number(value);
      if (value === '' || !Number.isFinite(parsedRate) || parsedRate < 0 || parsedRate > 20) {
        setError('Enter an ad rate between 0% and 20%.');
        return;
      }
      setApplying(true);
      try {
        const res = await previewOperationsPromotions({
          item_ids: selectedIds,
          action: parsedRate === 0 ? 'remove' : 'set_rate',
          proposed_rate_pct: parsedRate
        });
        const freshKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `bulk-promo-${Date.now()}`;
        setPromoIdemKey(freshKey);
        setPromoPreview(res);
      } catch (err) {
        setError(err?.message || 'Could not preview ad rate change.');
      } finally {
        setApplying(false);
      }
      return;
    }

    setApplying(true);
    try {
      const patch = {};
      if (field === 'reprice_locked') {
        patch.reprice_locked = value === 'true';
      } else {
        patch[field] = value;
      }
      await bulkUpdateItems(selectedIds, patch);
      setValue('');
      if (onApplied) await onApplied();
      if (onClearSelection) onClearSelection();
    } catch (err) {
      setError(err?.message || 'Bulk update failed.');
    } finally {
      setApplying(false);
    }
  };

  const handleConfirmPromoApply = async () => {
    if (!promoPreview || applyGuardRef.current || applying) return;
    applyGuardRef.current = true;
    setApplying(true);
    setError('');
    try {
      const res = await applyOperationsPromotions({
        preview_token: promoPreview.preview_token,
        confirmed: true,
        idempotency_key: promoIdemKey,
        item_ids: selectedIds
      });
      setStatusMsg(res?.message || 'Updated promoted ad rates.');
      setPromoPreview(null);
      setValue('');
      if (onApplied) await onApplied();
    } catch (err) {
      setError(err?.message || 'Could not update ad rates right now. Nothing was sent to eBay.');
      setPromoPreview(null);
    } finally {
      setApplying(false);
      applyGuardRef.current = false;
    }
  };

  return (
    <div className="rounded-xl bg-amber-500/10 border border-amber-500/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 flex-shrink-0">
      <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
        <CheckSquare className="w-4 h-4" />
        <span>{selectedIds.length} selected</span>
      </div>

      {statusMsg && (
        <div className="text-xs text-emerald-300">{statusMsg}</div>
      )}

      {error && (
        <div className="text-xs text-red-300 flex items-center gap-1">
          <AlertCircle className="w-3.5 h-3.5 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleApply} className="flex items-center gap-2 flex-wrap">
        <select
          value={field}
          onChange={(e) => { setField(e.target.value); setValue(''); setError(''); setStatusMsg(''); }}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200"
        >
          <option value="storage_location">Storage Bin</option>
          <option value="prep_status">Prep Status</option>
          <option value="source_vendor">Source Vendor</option>
          <option value="status">Status</option>
          <option value="reprice_locked">Reprice Lock</option>
          <option value="promoted_ad_rate">Promoted Ad Rate</option>
        </select>

        {field === 'prep_status' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select prep...</option>
            {PREP_STATUSES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        ) : field === 'source_vendor' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select vendor...</option>
            {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        ) : field === 'status' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select status...</option>
            <option value="Available">Available</option>
            <option value="Listed">Listed</option>
            <option value="Unsold">Unsold</option>
            <option value="Returned">Returned</option>
            <option value="Draft">Draft</option>
          </select>
        ) : field === 'reprice_locked' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select lock...</option>
            <option value="true">Lock Repricing</option>
            <option value="false">Unlock Repricing</option>
          </select>
        ) : field === 'promoted_ad_rate' ? (
          <input
            type="number"
            step="0.1"
            min="0"
            max="20"
            placeholder="0 to 20%"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-amber-300 font-mono w-24"
          />
        ) : (
          <input
            type="text"
            placeholder="e.g. Bin-A2"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white w-32"
          />
        )}

        <button
          type="submit"
          disabled={applying || (field !== 'storage_location' && value === '')}
          className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1 disabled:opacity-50"
        >
          {applying && <Loader2 className="w-3 h-3 animate-spin" />}
          {field === 'promoted_ad_rate'
            ? `Preview ${selectedIds.length}`
            : `Apply to ${selectedIds.length}`}
        </button>

        <button
          type="button"
          onClick={onClearSelection}
          className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          title="Clear selection"
        >
          <X className="w-4 h-4" />
        </button>
      </form>

      {promoPreview && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Preview bulk ad rate change"
        >
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-700 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h4 className="text-sm font-black text-white">Confirm bulk ad rate change</h4>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Promoted Listings boost visibility on eBay. Ad fees apply only when a promoted item sells.
                </p>
              </div>
              <button
                type="button"
                onClick={() => !applying && setPromoPreview(null)}
                aria-label="Close preview"
                className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-3 space-y-2 text-xs font-mono">
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Listings</span>
                <span className="text-white font-bold">{promoPreview.summary?.item_count ?? selectedIds.length}</span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">New ad rate</span>
                <span className="text-amber-300 font-bold">{Number(promoPreview.proposed_rate_pct ?? 0).toFixed(1)}%</span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Total projected ad spend</span>
                <span className="text-amber-300 font-bold">
                  ${Number(promoPreview.summary?.total_projected_ad_spend_usd ?? 0).toFixed(2)} ({(promoPreview.summary?.total_ad_spend_delta_usd ?? 0) >= 0 ? '+' : ''}${Number(promoPreview.summary?.total_ad_spend_delta_usd ?? 0).toFixed(2)})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-400">Below break-even floor</span>
                <span className={(promoPreview.summary?.below_floor_count ?? 0) > 0 ? 'text-rose-300 font-bold' : 'text-emerald-300 font-bold'}>
                  {promoPreview.summary?.below_floor_count ?? 0}
                </span>
              </div>
            </div>

            {promoPreview.soft_warning && (
              <div className="p-2.5 rounded-xl bg-amber-950/40 border border-amber-500/35 text-[11px] text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0" />
                <span>{promoPreview.soft_warning}</span>
              </div>
            )}

            {(promoPreview.summary?.below_floor_count ?? 0) > 0 && (
              <div className="p-2.5 rounded-xl bg-rose-950/40 border border-rose-500/40 text-[11px] text-rose-200 flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0" />
                <span>This ad rate drops profit below your break-even floor on {promoPreview.summary.below_floor_count} listing(s).</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setPromoPreview(null)}
                disabled={applying}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmPromoApply}
                disabled={applying}
                className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
