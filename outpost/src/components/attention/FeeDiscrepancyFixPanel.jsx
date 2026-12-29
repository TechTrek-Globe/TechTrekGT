import React, { useState } from 'react';
import { Loader2, CheckCircle2, AlertTriangle, X, DollarSign } from 'lucide-react';
import { fmtCurrency } from '../../utils/formulaPreview';

/**
 * Inline Fix now panel rendered inside Attention Queue sale_fee_discrepancy cards.
 * Supports three explicit states:
 *   1. Actuals found -> Apply eBay amounts (local sale record only, zero eBay writes, $0.00 cost)
 *   2. Label missing in eBay Finances -> Enter label cost or No label bought (owner reason required, audited)
 *   3. Actuals unavailable -> Explain plainly, keep card open, retain Snooze/Dismiss
 */
export function FeeDiscrepancyFixPanel({
  item,
  state,
  onApplyEbay,
  onSaveManualLabel,
  onSaveNoLabel,
  onClose
}) {
  const [labelCost, setLabelCost] = useState('');
  const [labelReason, setLabelReason] = useState('');
  const [noLabelMode, setNoLabelMode] = useState(false);
  const [noLabelReason, setNoLabelReason] = useState('');
  const [localError, setLocalError] = useState('');

  if (!state) return null;

  const saleId = item?.evidence?.sale_id || '';
  const preview = state.preview || null;
  const candidate = Array.isArray(preview?.candidates)
    ? (preview.candidates.find(c => c.sale_id === saleId) || preview.candidates[0] || null)
    : null;
  const saleStatus = Array.isArray(preview?.sale_statuses)
    ? (preview.sale_statuses.find(s => s.sale_id === saleId) || preview.sale_statuses[0] || null)
    : null;

  const showLabelMissing = Boolean(
    !state.loading &&
    !state.error &&
    preview &&
    (saleStatus?.status === 'label_missing' || saleStatus?.label_missing || candidate?.label_missing)
  );
  const showUnavailable = Boolean(
    !state.loading &&
    !state.error &&
    preview &&
    !candidate &&
    !showLabelMissing
  );

  const handleManualSubmit = async (e) => {
    e.preventDefault();
    setLocalError('');
    const rawCost = String(labelCost || '').trim();
    if (rawCost === '') {
      setLocalError('Enter the shipping label cost (0 or higher). Outpost never guesses label cost.');
      return;
    }
    const parsed = Number(rawCost);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setLocalError('Shipping label cost must be a valid non-negative dollar amount.');
      return;
    }
    const reason = labelReason.trim();
    if (reason.length < 3) {
      setLocalError('Enter a short reason (at least 3 characters) for the audit log.');
      return;
    }
    await onSaveManualLabel?.(item, parsed, reason);
  };

  const handleNoLabelSubmit = async (e) => {
    e.preventDefault();
    setLocalError('');
    const reason = noLabelReason.trim();
    if (reason.length < 3) {
      setLocalError('Enter a short reason (at least 3 characters) explaining why no label was bought.');
      return;
    }
    await onSaveNoLabel?.(item, reason);
  };

  return (
    <div
      data-testid={`fee-fix-panel-${saleId || item?.id}`}
      className="mt-1.5 p-3 rounded-lg bg-slate-950/85 border border-amber-500/35 space-y-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-bold text-amber-200 flex items-center gap-1.5">
          <DollarSign className="w-3.5 h-3.5 text-amber-400" />
          <span>Fix Fee & Label Discrepancy</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inline fix panel"
          className="text-slate-400 hover:text-white cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {state.loading && (
        <div className="flex items-center gap-2 text-slate-300 py-1">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
          <span>Checking eBay Finances for this sale...</span>
        </div>
      )}

      {(state.error || localError) && (
        <div role="alert" className="p-2 rounded-md bg-red-950/45 border border-red-500/40 text-red-200 flex items-start gap-1.5 text-[11px]">
          <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0 mt-0.5" />
          <span className="break-words">{localError || state.error}</span>
        </div>
      )}

      {!state.loading && candidate && (
        <div className="space-y-2" data-testid="fee-fix-actuals-found">
          <p className="text-[11px] text-slate-300">
            Updates your local Outpost sale record only. Zero eBay writes. $0.00 cost.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 text-[11px] font-mono">
            <div className="p-2 rounded bg-slate-900/90 border border-slate-800">
              <div className="text-slate-400">Platform Fee</div>
              <div className="text-slate-200">{fmtCurrency(candidate.before.platform_fees_amt)} {'->'} <strong className="text-amber-300">{fmtCurrency(candidate.after.platform_fees_amt)}</strong></div>
            </div>
            <div className="p-2 rounded bg-slate-900/90 border border-slate-800">
              <div className="text-slate-400">Ad Fee</div>
              <div className="text-slate-200">{fmtCurrency(candidate.before.promoted_listing_fee)} {'->'} <strong className="text-amber-300">{fmtCurrency(candidate.after.promoted_listing_fee)}</strong></div>
            </div>
            <div className="p-2 rounded bg-slate-900/90 border border-slate-800">
              <div className="text-slate-400">Shipping Label</div>
              <div className="text-slate-200">{fmtCurrency(candidate.before.actual_shipping_cost)} {'->'} <strong className="text-amber-300">{fmtCurrency(candidate.after.actual_shipping_cost)}</strong></div>
            </div>
            <div className="p-2 rounded bg-slate-900/90 border border-slate-800">
              <div className="text-slate-400">Net Profit</div>
              <div className="text-slate-200">{fmtCurrency(candidate.before.net_profit)} {'->'} <strong className={candidate.after.net_profit >= 0 ? 'text-emerald-300' : 'text-red-300'}>{fmtCurrency(candidate.after.net_profit)}</strong></div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={state.applying || state.savingLabel}
              onClick={() => onApplyEbay?.(item, preview, candidate)}
              className="px-3 py-1.5 rounded-md text-[11px] font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
            >
              {state.applying ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
              <span>{state.applying ? 'Applying...' : 'Apply eBay amounts'}</span>
            </button>
          </div>
        </div>
      )}

      {showLabelMissing && (
        <div className="space-y-2.5 pt-1 border-t border-slate-800/80" data-testid="fee-fix-label-missing">
          <p className="text-[11px] text-amber-200">
            No shipping label cost was found in eBay Finances for this sale. Outpost never guesses label cost.
          </p>

          <form onSubmit={handleManualSubmit} className="flex flex-wrap items-end gap-2">
            <div>
              <label htmlFor={`label-cost-${saleId}`} className="block text-[10.5px] font-semibold text-slate-300 mb-1">
                Enter label cost ($)
              </label>
              <input
                id={`label-cost-${saleId}`}
                type="number"
                step="0.01"
                min="0"
                value={labelCost}
                onChange={e => setLabelCost(e.target.value)}
                placeholder="0.00"
                className="w-28 rounded-md bg-slate-900 border border-slate-700 px-2 py-1 text-xs text-slate-100 outline-none focus:border-amber-500"
              />
            </div>
            <div className="flex-1 min-w-[160px]">
              <label htmlFor={`label-reason-${saleId}`} className="block text-[10.5px] font-semibold text-slate-300 mb-1">
                Reason (audited)
              </label>
              <input
                id={`label-reason-${saleId}`}
                type="text"
                value={labelReason}
                onChange={e => setLabelReason(e.target.value)}
                placeholder="e.g. Pirate Ship receipt"
                className="w-full rounded-md bg-slate-900 border border-slate-700 px-2 py-1 text-xs text-slate-100 outline-none focus:border-amber-500"
              />
            </div>
            <button
              type="submit"
              disabled={state.savingLabel || state.applying}
              className="px-2.5 py-1.5 rounded-md text-[11px] font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/40 flex items-center gap-1 disabled:opacity-60 cursor-pointer"
            >
              {state.savingLabel && <Loader2 className="w-3 h-3 animate-spin" />}
              <span>Save label cost</span>
            </button>
          </form>

          {!noLabelMode ? (
            <button
              type="button"
              onClick={() => { setNoLabelMode(true); setLocalError(''); }}
              className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 cursor-pointer"
            >
              No label bought
            </button>
          ) : (
            <form onSubmit={handleNoLabelSubmit} className="flex flex-wrap items-end gap-2 p-2 rounded-md bg-slate-900/70 border border-slate-800">
              <div className="flex-1 min-w-[180px]">
                <label htmlFor={`no-label-reason-${saleId}`} className="block text-[10.5px] font-semibold text-slate-300 mb-1">
                  Why was no label bought? (audited)
                </label>
                <input
                  id={`no-label-reason-${saleId}`}
                  type="text"
                  value={noLabelReason}
                  onChange={e => setNoLabelReason(e.target.value)}
                  placeholder="e.g. Local pickup or buyer-paid label"
                  className="w-full rounded-md bg-slate-950 border border-slate-700 px-2 py-1 text-xs text-slate-100 outline-none focus:border-amber-500"
                />
              </div>
              <button
                type="submit"
                disabled={state.savingLabel || state.applying}
                className="px-2.5 py-1.5 rounded-md text-[11px] font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 flex items-center gap-1 disabled:opacity-60 cursor-pointer"
              >
                {state.savingLabel && <Loader2 className="w-3 h-3 animate-spin" />}
                <span>Confirm no label bought</span>
              </button>
              <button
                type="button"
                onClick={() => { setNoLabelMode(false); setLocalError(''); }}
                className="px-2 py-1.5 rounded-md text-[11px] text-slate-300 hover:text-white cursor-pointer"
              >
                Cancel
              </button>
            </form>
          )}
        </div>
      )}

      {showUnavailable && (
        <div className="space-y-1 text-[11px] text-slate-300" data-testid="fee-fix-unavailable">
          <p className="text-amber-200">
            {saleStatus?.message || 'eBay actuals are unavailable for this sale right now.'}
          </p>
          <p className="text-slate-400">
            This warning stays open until updated. You can also Snooze or Dismiss it above.
          </p>
        </div>
      )}
    </div>
  );
}
