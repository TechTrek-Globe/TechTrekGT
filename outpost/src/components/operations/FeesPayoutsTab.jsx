import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Wallet, Loader2, AlertTriangle, CheckCircle2, DollarSign } from 'lucide-react';
import { getOperationsPayouts, previewFeeReconciliation } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { FeeReconcilePreviewModal } from './FeeReconcilePreviewModal';

export function FeesPayoutsTab({ refreshTick = 0, highlightSaleId = '', onMutated }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewModal, setPreviewModal] = useState(null);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const reqIdRef = useRef(0);
  const scrolledSaleIdRef = useRef('');

  const loadPayouts = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsPayouts();
      if (reqId === reqIdRef.current) setData(res);
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Failed to load payouts and fee variance.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPayouts();
  }, [loadPayouts, refreshTick]);

  useEffect(() => {
    const target = String(highlightSaleId || '').trim();
    if (!target || loading || !data || typeof document === 'undefined') return;
    if (scrolledSaleIdRef.current === target) return;
    const el = document.getElementById(`fee-variance-row-${target}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      scrolledSaleIdRef.current = target;
    }
  }, [highlightSaleId, loading, data]);

  const handleOpenPreview = async (saleIds = undefined) => {
    setPreviewLoading(true);
    setError('');
    try {
      const res = await previewFeeReconciliation(saleIds ? { sale_ids: saleIds } : {});
      setPreviewModal(res);
    } catch (e) {
      setError(e?.message || 'Failed to build fee reconciliation preview.');
    } finally {
      setPreviewLoading(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="p-10 text-center text-slate-300 text-xs flex flex-col items-center gap-2">
        <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
        <span>Loading payouts and fee reconciliation...</span>
      </div>
    );
  }

  const funds = data?.funds || null;
  const payouts = data?.payouts || [];
  const variances = data?.fee_variances || [];
  const summary = data?.summary || {};
  const driftedOnly = variances.filter(v => v.issue_type === 'fee_drift');
  const missingLabelCount = variances.filter(v => v.issue_type === 'missing_shipping_label').length;
  const targetSaleId = String(highlightSaleId || '').trim();

  return (
    <div className="space-y-4 pb-8">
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

      {/* Seller Funds Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div className="rounded-xl p-3.5 bg-slate-900/70 border border-emerald-500/25">
          <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">Available</div>
          <div className="text-lg font-black font-mono text-white mt-1">{fmtCurrency(funds?.available_funds ?? 0)}</div>
        </div>
        <div className="rounded-xl p-3.5 bg-slate-900/70 border border-cyan-500/25">
          <div className="text-[11px] font-bold uppercase tracking-wider text-cyan-300">Processing</div>
          <div className="text-lg font-black font-mono text-white mt-1">{fmtCurrency(funds?.processing_funds ?? 0)}</div>
        </div>
        <div className="rounded-xl p-3.5 bg-slate-900/70 border border-amber-500/25">
          <div className="text-[11px] font-bold uppercase tracking-wider text-amber-300">On Hold</div>
          <div className="text-lg font-black font-mono text-white mt-1">{fmtCurrency(funds?.funds_on_hold ?? 0)}</div>
        </div>
        <div className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-700/80">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Payouts Total</div>
          <div className="text-lg font-black font-mono text-white mt-1">{fmtCurrency(summary.total_payouts_recorded ?? 0)}</div>
        </div>
      </div>

      {/* Fee & Label Totals */}
      <div className="rounded-xl p-3.5 bg-slate-900/60 border border-slate-800 space-y-2.5">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
          <div>
            <span className="text-slate-400 block">eBay Gross Sales</span>
            <strong className="font-mono text-white">{fmtCurrency(summary.total_gross ?? 0)}</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Final Value + Reg</span>
            <strong className="font-mono text-amber-200">{fmtCurrency(summary.total_fvf_and_reg ?? 0)}</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Promoted Ad Fees</span>
            <strong className="font-mono text-amber-200">{fmtCurrency(summary.total_ad_fees ?? 0)}</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Shipping Labels</span>
            <strong className="font-mono text-slate-200">{fmtCurrency(summary.total_shipping_labels ?? 0)}</strong>
          </div>
        </div>
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px]" data-testid="fees-promotions-status-note">
          {data?.capabilities?.promotions && !data.capabilities.promotions.promotions_write ? (
            <>
              <span className="text-amber-200">
                Promoted Listings: Available after updating eBay permissions
              </span>
              <a href="/outpost/settings?tab=integrations" className="font-bold text-amber-300 underline hover:text-amber-200">
                Open Settings
              </a>
            </>
          ) : data?.capabilities?.promotions && !data.capabilities.promotions.actions_enabled ? (
            <span className="text-slate-300">
              Promoted Listings: Temporarily paused for changes. Realized ad fees above stay up to date.
            </span>
          ) : (
            <span className="text-slate-400">
              Promoted Listings: Adjust ad rates per item or in bulk from Inventory with a fee preview before confirming.
            </span>
          )}
        </div>
      </div>

      {/* Drifted / Unreconciled Sales */}
      <div className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-black text-white flex items-center gap-1.5">
              <DollarSign className="w-4 h-4 text-amber-400" />
              Fee & Label Variance ({variances.length})
            </h3>
            <p className="text-[11px] text-slate-400">
              {driftedOnly.length} sale(s) differ from staged eBay Finances charges; {missingLabelCount} missing label cost (7+ days); {summary.unreconciled_count || 0} missing Finances order match.
            </p>
          </div>
          {driftedOnly.length > 0 && (
            <button
              type="button"
              onClick={() => handleOpenPreview()}
              disabled={previewLoading}
              className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {previewLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Preview Fee Reconciliation ({driftedOnly.length})
            </button>
          )}
        </div>

        {variances.length === 0 ? (
          <div className="text-xs text-slate-300 p-4 rounded-xl border border-slate-800 bg-slate-950/40">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 inline mr-1.5" />
            All eBay sales align with verified Finances charges.
          </div>
        ) : (
          <div className="space-y-2">
            {variances.map(v => {
              const isHighlighted = Boolean(targetSaleId && String(v.id) === targetSaleId);
              return (
                <div
                  key={v.id}
                  id={`fee-variance-row-${v.id}`}
                  data-sale-id={v.id}
                  data-highlighted={isHighlighted ? 'true' : 'false'}
                  className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2 transition-all ${
                    isHighlighted
                      ? 'border-amber-400/80 ring-2 ring-amber-400/50 bg-amber-500/10'
                      : 'border-slate-800 bg-slate-950/60'
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-bold text-white break-words">{v.item_name || v.sku || v.id}</span>
                      {isHighlighted && (
                        <span className="px-1.5 py-0 rounded bg-amber-500/25 border border-amber-400/50 text-[10px] font-bold text-amber-100">
                          Focused
                        </span>
                      )}
                      {v.issue_type === 'missing_shipping_label' && (
                        <span className="px-1.5 py-0 rounded bg-amber-500/15 border border-amber-500/35 text-[10px] font-semibold text-amber-200">
                          Missing label (7+ days)
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 break-all">
                      {v.sale_date} | Order: {v.ebay_order_id || 'missing'}
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-300 font-mono">
                      <span>Fees: {fmtCurrency(v.platform_fees_amt)}{v.proposed_platform_fees != null ? ` -> ${fmtCurrency(v.proposed_platform_fees)}` : ''}</span>
                      <span>Label: {fmtCurrency(v.actual_shipping_cost)}{v.proposed_shipping_cost != null ? ` -> ${fmtCurrency(v.proposed_shipping_cost)}` : ''}</span>
                    </div>
                    {v.auto_check_reason && (
                      <p className="text-[11px] text-slate-400 leading-snug">
                        Automatic check could not finish this one because {v.auto_check_reason}.
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-2 flex-shrink-0">
                    {v.issue_type === 'fee_drift' || v.ebay_order_id ? (
                      <button
                        type="button"
                        onClick={() => handleOpenPreview([v.id])}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/40 cursor-pointer"
                      >
                        Preview Fix
                      </button>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                        Needs Order ID
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Payout History */}
      <div className="rounded-2xl bg-slate-900/70 border border-slate-800 p-4 space-y-3">
        <h3 className="text-sm font-black text-white flex items-center gap-1.5">
          <Wallet className="w-4 h-4 text-emerald-400" />
          Recent eBay Payouts ({payouts.length})
        </h3>
        {payouts.length === 0 ? (
          <div className="text-xs text-slate-300">No payouts pulled yet. Run Pull eBay Operations to load payout history.</div>
        ) : (
          <div className="space-y-2">
            {payouts.map(p => (
              <div key={p.id} className="p-3 rounded-xl border border-slate-800 bg-slate-950/60 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-mono text-slate-200 break-all">{p.payout_id}</div>
                  <div className="text-[11px] text-slate-400">
                    {p.payout_date ? formatEasternDateTime(p.payout_date) : 'Date pending'} | {p.transaction_count} txn(s){p.payout_instrument ? ` | ${p.payout_instrument}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-200 border border-emerald-500/35">
                    {p.payout_status}
                  </span>
                  <span className="font-mono font-bold text-white">{fmtCurrency(p.amount)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <FeeReconcilePreviewModal
        isOpen={Boolean(previewModal)}
        preview={previewModal}
        onClose={() => setPreviewModal(null)}
        onApplied={(res) => {
          setBanner(`Applied verified eBay fees to ${res?.applied_count || 0} sale(s).`);
          loadPayouts();
          onMutated?.();
        }}
      />
    </div>
  );
}
