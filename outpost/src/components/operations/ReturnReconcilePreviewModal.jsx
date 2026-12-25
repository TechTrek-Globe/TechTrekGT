import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, AlertTriangle, Loader2, RotateCcw } from 'lucide-react';
import { previewReturnReconciliation, applyReturnReconciliation } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatCaseBadgeLabel } from '../../utils/orderFormatting';

export function ReturnReconcilePreviewModal({ isOpen, caseItem, onClose, onApplied }) {
  const [targetStatus, setTargetStatus] = useState('Returned');
  const [shippingLoss, setShippingLoss] = useState('0');
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isOpen || !caseItem) return;
    setTargetStatus('Returned');
    setShippingLoss('0');
    setPreview(null);
    setError('');
  }, [isOpen, caseItem]);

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

  if (!isOpen || !caseItem || typeof document === 'undefined') return null;

  const handleLoadPreview = async () => {
    setLoading(true);
    setError('');
    try {
      const lossVal = Math.max(0, parseFloat(shippingLoss) || 0);
      const res = await previewReturnReconciliation({
        case_id: caseItem.id,
        target_status: targetStatus,
        shipping_loss: lossVal
      });
      setPreview(res);
    } catch (e) {
      setError(e?.message || 'Failed to build return preview.');
    } finally {
      setLoading(false);
    }
  };

  const handleApply = async () => {
    if (!preview?.preview_token) return;
    setApplying(true);
    setError('');
    try {
      const lossVal = Math.max(0, parseFloat(shippingLoss) || 0);
      const res = await applyReturnReconciliation({
        case_id: caseItem.id,
        target_status: targetStatus,
        shipping_loss: lossVal,
        preview_token: preview.preview_token
      });
      onApplied?.(res);
      onClose();
    } catch (e) {
      setError(e?.message || 'Failed to settle return locally.');
    } finally {
      setApplying(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-label="Preview Local Return Settlement">
      <div className="bg-slate-900 border border-slate-700/80 rounded-t-2xl sm:rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-900/95">
          <div className="flex items-center gap-2 min-w-0">
            <RotateCcw className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <h2 className="text-sm font-black text-white truncate">Local Return Settlement Preview</h2>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" aria-label="Close modal">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3">
          <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/35 text-amber-200 text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400" />
            <span>Local Outpost ledger only. This does NOT issue any refund, approve a return, or close the case on eBay.</span>
          </div>

          <div className="text-xs text-slate-300 space-y-1">
            <div><strong className="text-white">Case:</strong> {formatCaseBadgeLabel(caseItem.case_type, caseItem.case_status)}</div>
            <div className="font-mono break-all"><strong className="text-white">Order:</strong> {caseItem.ebay_order_id || caseItem.external_case_id}</div>
            <div><strong className="text-white">Refund / Claim:</strong> {fmtCurrency(caseItem.refund_amount || caseItem.claim_amount || 0)}</div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Restore Item Status To</label>
              <select
                value={targetStatus}
                onChange={e => { setTargetStatus(e.target.value); setPreview(null); }}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                <option value="Returned">Returned</option>
                <option value="Available">Available (Restock)</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Unrecovered Shipping Loss ($)</label>
              <input
                type="text"
                inputMode="decimal"
                value={shippingLoss}
                onChange={e => {
                  const cleaned = e.target.value.replace(/[^0-9.]/g, '');
                  setShippingLoss(cleaned);
                  setPreview(null);
                }}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs font-mono text-white"
              />
            </div>
          </div>

          {preview && (
            <div className="p-3 rounded-xl border border-slate-700 bg-slate-950/70 text-xs space-y-1.5">
              {preview.sale_effect ? (
                <div className="text-red-200">
                  Removes local sale <code className="font-mono">{preview.sale_effect.will_delete_sale_id}</code> (Gross {fmtCurrency(preview.sale_effect.gross_sale_price)}, Profit removed {fmtCurrency(preview.sale_effect.net_profit_removed)}).
                </div>
              ) : (
                <div className="text-slate-300">No linked local sale row to remove (will mark case reconciled locally).</div>
              )}
              {preview.item_effect && (
                <div className="text-slate-200">
                  Item <strong>{preview.item_effect.sku || preview.item_effect.item_name}</strong>: {preview.item_effect.status_before} {'->'} <strong className="text-amber-300">{preview.item_effect.status_after}</strong>. Landed cost: {fmtCurrency(preview.item_effect.true_total_cost_before)} {'->'} <strong>{fmtCurrency(preview.item_effect.true_total_cost_after)}</strong>.
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200 text-xs">{error}</div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-slate-800 bg-slate-900/95">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer">
            Cancel
          </button>
          {!preview ? (
            <button
              type="button"
              onClick={handleLoadPreview}
              disabled={loading}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Generate Preview
            </button>
          ) : (
            <button
              type="button"
              onClick={handleApply}
              disabled={applying}
              className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-red-500 hover:bg-red-400 text-white flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Confirm Local Settlement
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
