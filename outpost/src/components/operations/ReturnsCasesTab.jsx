import React, { useState, useEffect, useCallback, useRef } from 'react';
import { RotateCcw, ExternalLink, Loader2, AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import { getOperationsCases } from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';
import {
  formatCaseBadgeLabel,
  formatCaseSourceLabel,
  formatCaseReasonLabel,
  formatCapabilityStatusLabel
} from '../../utils/orderFormatting';
import { ReturnReconcilePreviewModal } from './ReturnReconcilePreviewModal';

export function ReturnsCasesTab({ refreshTick = 0, onMutated }) {
  const [statusFilter, setStatusFilter] = useState('all');
  const [cases, setCases] = useState([]);
  const [capabilities, setCapabilities] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState(null);
  const [previewCase, setPreviewCase] = useState(null);
  const reqIdRef = useRef(0);

  const loadCases = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsCases({ status: statusFilter });
      if (reqId === reqIdRef.current) {
        setCases(res.cases || []);
        setCapabilities(res.capabilities || {});
      }
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Failed to load returns and cases.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    loadCases();
  }, [loadCases, refreshTick]);

  const poCap = capabilities?.post_order_returns;
  const poUnavailable = poCap === 'unavailable_scope_or_app_approval' || poCap === 'error' || poCap === 'timeout';

  return (
    <div className="space-y-3 pb-8">
      {poUnavailable && (
        <div className="p-3 rounded-xl bg-amber-950/35 border border-amber-500/35 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
            <div className="min-w-0 break-words">
              <strong>Post-Order Return Search unavailable</strong> ({formatCapabilityStatusLabel(poCap)}). Cancellations, refunds, and payment disputes from Fulfillment and Finances APIs remain active below.
            </div>
          </div>
          <a
            href="https://www.ebay.com/sh/ord/return"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-200 font-semibold whitespace-nowrap"
          >
            <span>Open Seller Hub Returns</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'all', label: 'All Cases' },
            { id: 'action_required', label: 'Action Needed' },
            { id: 'open', label: 'Open' },
            { id: 'reconciled', label: 'Settled Locally' }
          ].map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setStatusFilter(t.id)}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                statusFilter === t.id
                  ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                  : 'bg-slate-900 text-slate-300 border-slate-700/80 hover:border-slate-600'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="text-[11px] text-slate-400">
          Refund issuing is disabled in Outpost (use Seller Hub).
        </div>
      </div>

      {banner && (
        <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
          <span>{banner}</span>
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-red-950/40 border border-red-500/35 text-red-200 text-xs">{error}</div>
      )}

      {loading ? (
        <div className="p-10 text-center text-slate-300 text-xs flex flex-col items-center gap-2">
          <Loader2 className="w-5 h-5 animate-spin text-amber-400" />
          <span>Loading returns and cancellations...</span>
        </div>
      ) : cases.length === 0 ? (
        <div className="p-8 text-center rounded-2xl border border-slate-800 bg-slate-900/50 text-slate-300 text-xs">
          <CheckCircle2 className="w-6 h-6 text-slate-400 mx-auto mb-2" />
          No return, cancellation, refund, or dispute cases in this filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2.5">
          {cases.map(c => (
            <div key={c.id} className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                    Number(c.requires_action) === 1
                      ? 'bg-red-500/20 text-red-200 border-red-500/40'
                      : c.local_reconciled_at
                        ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                        : 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                  }`}>
                    {formatCaseBadgeLabel(c.case_type, c.case_status)}
                  </span>
                  {Number(c.requires_action) === 1 && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-red-300">
                      <ShieldAlert className="w-3.5 h-3.5" /> Action Needed
                    </span>
                  )}
                  <span className="text-[11px] text-slate-400">{formatCaseSourceLabel(c.case_source)}</span>
                </div>

                <div className="text-sm font-semibold text-white break-words">
                  {c.item_name || formatCaseReasonLabel(c.reason) || `Order ${c.ebay_order_id || c.external_case_id}`}
                </div>

                {c.item_name && c.reason && (
                  <div className="text-[11px] text-slate-300 break-words">
                    Reason: <span className="text-slate-200 font-medium">{formatCaseReasonLabel(c.reason)}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300">
                  <span className="font-mono break-all">Order: {c.ebay_order_id || 'n/a'}</span>
                  {c.refund_amount > 0 && <span>Refund: <strong className="font-mono text-red-200">{fmtCurrency(c.refund_amount)}</strong></span>}
                  {c.claim_amount > 0 && <span>Claim: <strong className="font-mono text-slate-200">{fmtCurrency(c.claim_amount)}</strong></span>}
                  {c.response_due_at && <span>Due: <strong className="text-amber-200">{formatEasternDateTime(c.response_due_at)}</strong></span>}
                  {c.local_reconciled_at && <span className="text-emerald-300">Settled locally {formatEasternDateTime(c.local_reconciled_at)}</span>}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
                {!c.local_reconciled_at && (c.case_type === 'return' || c.case_type === 'refund' || c.case_type === 'cancellation') && (
                  <button
                    type="button"
                    onClick={() => setPreviewCase(c)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/40 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Preview Local Settlement</span>
                  </button>
                )}
                <a
                  href={c.seller_hub_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 whitespace-nowrap"
                >
                  <span>Seller Hub</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          ))}
        </div>
      )}

      <ReturnReconcilePreviewModal
        isOpen={Boolean(previewCase)}
        caseItem={previewCase}
        onClose={() => setPreviewCase(null)}
        onApplied={(res) => {
          setBanner(res?.message || 'Local return settlement applied.');
          loadCases();
          onMutated?.();
        }}
      />
    </div>
  );
}
