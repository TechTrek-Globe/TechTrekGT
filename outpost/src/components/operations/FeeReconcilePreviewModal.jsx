import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, AlertTriangle, Loader2, CheckCircle2, DollarSign } from 'lucide-react';
import { applyFeeReconciliation } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';

export function FeeReconcilePreviewModal({ isOpen, preview, onClose, onApplied }) {
  const [selectedIds, setSelectedIds] = useState({});
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen || !preview) return;
    const init = {};
    for (const c of (preview.candidates || [])) init[c.sale_id] = true;
    setSelectedIds(init);
    setError('');
  }, [isOpen, preview]);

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

  if (!isOpen || !preview || typeof document === 'undefined') return null;

  const candidates = preview.candidates || [];
  const chosen = candidates.filter(c => selectedIds[c.sale_id]);
  const totalDelta = chosen.reduce((sum, c) => sum + Number(c.profit_delta || 0), 0);

  const toggleOne = (saleId) => {
    setSelectedIds(prev => ({ ...prev, [saleId]: !prev[saleId] }));
  };

  const handleApply = async () => {
    if (chosen.length === 0) {
      setError('Select at least one sale to update.');
      return;
    }
    setApplying(true);
    setError('');
    try {
      const idempotencyKey = `feerec_${Date.now()}_${chosen.length}`;
      const res = await applyFeeReconciliation({
        preview_token: preview.preview_token,
        selected_sale_ids: chosen.map(c => c.sale_id),
        idempotency_key: idempotencyKey
      });
      onApplied?.(res);
      onClose();
    } catch (e) {
      setError(e?.message || 'Failed to apply fee reconciliation.');
    } finally {
      setApplying(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-label="Preview Fee Reconciliation">
      <div className="bg-slate-900 border border-slate-700/80 rounded-t-2xl sm:rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-900/95">
          <div className="flex items-center gap-2 min-w-0">
            <DollarSign className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <h2 className="text-sm font-black text-white truncate">Preview Fee Reconciliation</h2>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" aria-label="Close modal">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3 flex-1 min-h-0">
          <p className="text-xs text-slate-300">
            Updates local <code className="text-amber-300">auction_sales</code> rows to match verified eBay Finances API charges (Final Value Fee, regulatory fee, promoted ad fee, and shipping label cost). Zero eBay write calls are made.
          </p>

          {error && (
            <div className="p-2.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-400" />
              <span className="min-w-0 break-words">{error}</span>
            </div>
          )}

          {candidates.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-300 border border-slate-800 rounded-xl bg-slate-950/40">
              <CheckCircle2 className="w-6 h-6 text-emerald-400 mx-auto mb-2" />
              All reconciled eBay sales match verified Finances charges.
            </div>
          ) : (
            <div className="space-y-2">
              {candidates.map(c => (
                <label key={c.sale_id} className="block p-3 rounded-xl border border-slate-800 bg-slate-950/60 hover:border-slate-700 cursor-pointer">
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={Boolean(selectedIds[c.sale_id])}
                      onChange={() => toggleOne(c.sale_id)}
                      className="mt-0.5 accent-amber-500"
                    />
                    <div className="flex-1 min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-white break-words">{c.item_name || c.sku || c.sale_id}</div>
                          <div className="text-[11px] font-mono text-slate-400 break-all">
                            Order {c.ebay_order_id || 'unknown'} | {c.sale_date}
                          </div>
                        </div>
                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-mono font-bold border ${
                          c.profit_delta < 0
                            ? 'bg-red-500/15 text-red-200 border-red-500/35'
                            : c.profit_delta > 0
                              ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                              : 'bg-slate-800 text-slate-300 border-slate-700'
                        }`}>
                          Profit {c.profit_delta >= 0 ? '+' : ''}{fmtCurrency(c.profit_delta)}
                        </span>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono">
                        <div className="bg-slate-900/80 rounded-lg p-2 border border-slate-800/80">
                          <div className="text-slate-400">Platform Fee</div>
                          <div className="text-slate-200">{fmtCurrency(c.before.platform_fees_amt)} {'->'} <strong className="text-amber-300">{fmtCurrency(c.after.platform_fees_amt)}</strong></div>
                        </div>
                        <div className="bg-slate-900/80 rounded-lg p-2 border border-slate-800/80">
                          <div className="text-slate-400">Ad Fee</div>
                          <div className="text-slate-200">{fmtCurrency(c.before.promoted_listing_fee)} {'->'} <strong className="text-amber-300">{fmtCurrency(c.after.promoted_listing_fee)}</strong></div>
                        </div>
                        <div className="bg-slate-900/80 rounded-lg p-2 border border-slate-800/80">
                          <div className="text-slate-400">Shipping Label</div>
                          <div className="text-slate-200">{fmtCurrency(c.before.actual_shipping_cost)} {'->'} <strong className="text-amber-300">{fmtCurrency(c.after.actual_shipping_cost)}</strong></div>
                        </div>
                        <div className="bg-slate-900/80 rounded-lg p-2 border border-slate-800/80">
                          <div className="text-slate-400">Net Profit</div>
                          <div className="text-slate-200">{fmtCurrency(c.before.net_profit)} {'->'} <strong className={c.after.net_profit >= 0 ? 'text-emerald-300' : 'text-red-300'}>{fmtCurrency(c.after.net_profit)}</strong></div>
                        </div>
                      </div>
                    </div>
                  </div>
                </label>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-t border-slate-800 bg-slate-900/95">
          <div className="text-xs font-mono text-slate-300">
            Selected: <strong className="text-white">{chosen.length}</strong> | Net Profit Delta: <strong className={totalDelta < 0 ? 'text-red-300' : 'text-emerald-300'}>{totalDelta >= 0 ? '+' : ''}{fmtCurrency(totalDelta)}</strong>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApply}
              disabled={applying || chosen.length === 0}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Apply {chosen.length} Sale{chosen.length === 1 ? '' : 's'}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
