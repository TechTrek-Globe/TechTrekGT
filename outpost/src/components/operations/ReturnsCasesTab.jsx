import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  RotateCcw,
  ExternalLink,
  Loader2,
  AlertTriangle,
  CheckCircle2,
  ShieldAlert,
  RefreshCw,
  Clock,
  MessageSquare,
  ChevronDown,
  ChevronUp,
  X
} from 'lucide-react';
import {
  getOperationsCases,
  syncOperationsBuyerRequests,
  previewOperationsBuyerRequest,
  applyOperationsBuyerRequest
} from '../../utils/auctionApi';
import { fmtCurrency } from '../../utils/formulaPreview';
import { formatEasternDateTime } from '../../utils/dateFormat';
import {
  formatCaseBadgeLabel,
  formatCaseSourceLabel,
  formatCaseReasonLabel
} from '../../utils/orderFormatting';
import { ReturnReconcilePreviewModal } from './ReturnReconcilePreviewModal';

const PERMISSION_REQUIRED_COPY = 'Available after updating eBay permissions';
const MESSAGE_MAX_CHARS = 500;

const FAMILY_META = [
  { key: 'returns', label: 'Returns' },
  { key: 'cancellations', label: 'Cancellations' },
  { key: 'inquiries', label: 'Missing items' },
  { key: 'payment_disputes', label: 'Payment disputes' }
];

const CLOSED_STATUS_SET = new Set([
  'CLOSED',
  'COMPLETED',
  'CANCELED',
  'CANCELLED',
  'REFUNDED',
  'DECLINED',
  'SELLER_WON',
  'BUYER_WON',
  'EXPIRED'
]);

const RESPONSE_ACTIONS_BY_FAMILY = {
  returns: [
    { id: 'approve_return', label: 'Approve return' },
    { id: 'decline_return', label: 'Decline return' },
    { id: 'issue_full_refund', label: 'Issue full refund' },
    { id: 'issue_partial_refund', label: 'Issue partial refund', needsAmount: true },
    { id: 'send_return_message', label: 'Send message', needsMessage: true }
  ],
  cancellations: [
    { id: 'approve_cancellation', label: 'Approve cancellation' },
    { id: 'reject_cancellation', label: 'Decline cancellation' }
  ],
  inquiries: [
    { id: 'respond_inquiry_tracking', label: 'Share tracking update' },
    { id: 'issue_inquiry_refund', label: 'Issue refund', needsAmount: true },
    { id: 'send_inquiry_message', label: 'Send message', needsMessage: true }
  ],
  payment_disputes: [
    { id: 'accept_dispute', label: 'Accept dispute' },
    { id: 'contest_dispute', label: 'Contest dispute' }
  ]
};

const SKU_CHECK_RE = /\bOP-\d{6}-[A-Z0-9]{4}\b/i;
const LOT_INVOICE_CHECK_RE = /\b(?:lot|invoice)\s*#?\s*\d{3,}\b/i;
const ITEM_NUM_CHECK_RE = /\bitem\s*#\s*\d{5,}\b/i;
const EMAIL_CHECK_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_CHECK_RE = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/;
const ADDRESS_CHECK_RE = /\b\d{1,5}\s+[A-Za-z0-9.'-]+\s+(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Ct|Court|Way|Pkwy|Parkway|Cir|Circle|Pl|Place)\b/i;

function getClientMessageError(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (clean.length > MESSAGE_MAX_CHARS) {
    return `Message must be ${MESSAGE_MAX_CHARS} characters or fewer.`;
  }
  if (
    SKU_CHECK_RE.test(clean) ||
    LOT_INVOICE_CHECK_RE.test(clean) ||
    ITEM_NUM_CHECK_RE.test(clean) ||
    EMAIL_CHECK_RE.test(clean) ||
    PHONE_CHECK_RE.test(clean) ||
    ADDRESS_CHECK_RE.test(clean)
  ) {
    return 'Remove internal SKU/lot numbers or personal contact details (email, phone, or street address) before sending.';
  }
  return '';
}

function resolveFamily(c) {
  if (c?.request_family) return c.request_family;
  const source = String(c?.case_source || '').toLowerCase();
  const type = String(c?.case_type || '').toLowerCase();
  if (source.includes('dispute') || type === 'dispute') return 'payment_disputes';
  if (source.includes('inquiry') || type === 'inquiry' || type === 'inr') return 'inquiries';
  if (source.includes('cancel') || type === 'cancellation' || type === 'cancel') return 'cancellations';
  return 'returns';
}

function getDeadlineBadge(c) {
  if (!c?.response_due_at) return null;
  const dueMs = new Date(c.response_due_at).getTime();
  if (!Number.isFinite(dueMs)) return null;
  const diffHours = (dueMs - Date.now()) / 3600000;
  if (diffHours < 0) {
    return { label: 'Overdue', cls: 'bg-red-500/20 text-red-200 border-red-500/40' };
  }
  if (diffHours <= 24) {
    const hrs = Math.max(1, Math.ceil(diffHours));
    return { label: `Due in ${hrs}h`, cls: 'bg-amber-500/20 text-amber-200 border-amber-500/40' };
  }
  return null;
}

function sortBySoonestDeadline(a, b) {
  const aDue = a?.response_due_at ? new Date(a.response_due_at).getTime() : Number.POSITIVE_INFINITY;
  const bDue = b?.response_due_at ? new Date(b.response_due_at).getTime() : Number.POSITIVE_INFINITY;
  const aValid = Number.isFinite(aDue) ? aDue : Number.POSITIVE_INFINITY;
  const bValid = Number.isFinite(bDue) ? bDue : Number.POSITIVE_INFINITY;
  if (aValid !== bValid) return aValid - bValid;
  const aOpen = new Date(a?.opened_at || a?.created_at || 0).getTime() || 0;
  const bOpen = new Date(b?.opened_at || b?.created_at || 0).getTime() || 0;
  return bOpen - aOpen;
}

function BuyerRequestResponseModal({ isOpen, caseItem, familyGranted, actionsEnabled, onClose, onApplied }) {
  const family = resolveFamily(caseItem);
  const actions = RESPONSE_ACTIONS_BY_FAMILY[family] || RESPONSE_ACTIONS_BY_FAMILY.returns;
  const [selectedAction, setSelectedAction] = useState(actions[0]?.id || 'approve_return');
  const [refundAmount, setRefundAmount] = useState('');
  const [shippingLoss, setShippingLoss] = useState('0');
  const [messageNote, setMessageNote] = useState('');
  const [preview, setPreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const submittingRef = useRef(false);

  const activeActionDef = actions.find(a => a.id === selectedAction) || actions[0];
  const messageValidationError = useMemo(() => getClientMessageError(messageNote), [messageNote]);

  useEffect(() => {
    if (!isOpen || !caseItem) return;
    const nextActions = RESPONSE_ACTIONS_BY_FAMILY[resolveFamily(caseItem)] || RESPONSE_ACTIONS_BY_FAMILY.returns;
    setSelectedAction(nextActions[0]?.id || 'approve_return');
    setRefundAmount(caseItem.claim_amount > 0 ? String(Number(caseItem.claim_amount).toFixed(2)) : '');
    setShippingLoss('0');
    setMessageNote('');
    setPreview(null);
    setError('');
    submittingRef.current = false;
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

  const handlePreview = async () => {
    if (messageValidationError) {
      setError(messageValidationError);
      return;
    }
    setLoadingPreview(true);
    setError('');
    try {
      const payload = {
        case_id: caseItem.id,
        action: selectedAction,
        shipping_loss: Math.max(0, parseFloat(shippingLoss) || 0),
        message: messageNote.trim() || undefined
      };
      if (activeActionDef?.needsAmount) {
        payload.refund_amount = parseFloat(refundAmount) || 0;
      }
      const res = await previewOperationsBuyerRequest(payload);
      setPreview(res);
    } catch (e) {
      setError(e?.message || 'Could not build response preview.');
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleConfirmSend = async () => {
    if (!preview?.preview_token || submittingRef.current) return;
    if (messageValidationError) {
      setError(messageValidationError);
      return;
    }
    submittingRef.current = true;
    setApplying(true);
    setError('');
    try {
      const idemKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `br-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await applyOperationsBuyerRequest({
        preview_token: preview.preview_token,
        confirmed: true,
        idempotency_key: idemKey,
        message: messageNote.trim() || undefined
      });
      onApplied?.(res);
      onClose();
    } catch (e) {
      setError(e?.message || 'Could not send response right now. Nothing was changed.');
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
      aria-label="Preview buyer request response"
    >
      <div className="bg-slate-900 border border-slate-700/80 rounded-t-2xl sm:rounded-2xl w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="sticky top-0 z-10 flex items-center justify-between px-4 py-3 border-b border-slate-800 bg-slate-900/95">
          <div className="flex items-center gap-2 min-w-0">
            <MessageSquare className="w-4 h-4 text-amber-400 flex-shrink-0" />
            <h2 className="text-sm font-black text-white truncate">Preview Response</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
            aria-label="Close preview"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto space-y-3 text-xs">
          {!familyGranted && (
            <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/35 text-amber-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400" />
              <span>{PERMISSION_REQUIRED_COPY}. You can still review this request here or finish in Seller Hub.</span>
            </div>
          )}

          {!actionsEnabled && familyGranted && (
            <div className="p-2.5 rounded-lg bg-slate-800/80 border border-slate-700 text-slate-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400" />
              <span>Sending replies from Outpost is temporarily turned off. You can review the impact here or finish in Seller Hub.</span>
            </div>
          )}

          <div className="space-y-1 text-slate-300">
            <div><strong className="text-white">Request:</strong> {formatCaseBadgeLabel(caseItem.case_type, caseItem.case_status)}</div>
            <div className="font-mono break-all"><strong className="text-white">Order:</strong> {caseItem.ebay_order_id || 'Not linked'}</div>
            {caseItem.response_due_at && (
              <div><strong className="text-white">Respond by:</strong> <span className="text-amber-200">{formatEasternDateTime(caseItem.response_due_at)}</span></div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className={activeActionDef?.needsAmount ? '' : 'sm:col-span-2'}>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1" htmlFor="br-action-select">Choose response</label>
              <select
                id="br-action-select"
                value={selectedAction}
                onChange={e => { setSelectedAction(e.target.value); setPreview(null); setError(''); }}
                className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white"
              >
                {actions.map(a => (
                  <option key={a.id} value={a.id}>{a.label}</option>
                ))}
              </select>
            </div>
            {activeActionDef?.needsAmount && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-300 mb-1" htmlFor="br-refund-amount">Refund amount ($)</label>
                <input
                  id="br-refund-amount"
                  type="text"
                  inputMode="decimal"
                  value={refundAmount}
                  onChange={e => {
                    setRefundAmount(e.target.value.replace(/[^0-9.]/g, ''));
                    setPreview(null);
                  }}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs font-mono text-white"
                />
              </div>
            )}
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1" htmlFor="br-shipping-loss">Unrecovered shipping loss ($)</label>
            <input
              id="br-shipping-loss"
              type="text"
              inputMode="decimal"
              value={shippingLoss}
              onChange={e => {
                setShippingLoss(e.target.value.replace(/[^0-9.]/g, ''));
                setPreview(null);
              }}
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs font-mono text-white"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-[11px] font-semibold text-slate-300" htmlFor="br-note-input">Optional buyer note</label>
              <span className={`text-[10px] font-mono ${messageNote.length > MESSAGE_MAX_CHARS ? 'text-red-300' : 'text-slate-400'}`}>
                {messageNote.length} / {MESSAGE_MAX_CHARS}
              </span>
            </div>
            <textarea
              id="br-note-input"
              rows={3}
              value={messageNote}
              onChange={e => { setMessageNote(e.target.value); setPreview(null); }}
              placeholder="Write a polite note without SKU numbers, lot numbers, email, phone, or street address."
              className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-2 text-xs text-white placeholder-slate-500 resize-none"
            />
            {messageValidationError && (
              <div className="mt-1 text-[11px] text-red-300 font-medium">{messageValidationError}</div>
            )}
          </div>

          {preview && (
            <div className="p-3 rounded-xl border border-slate-700 bg-slate-950/80 space-y-2">
              {preview.deadline_warning?.urgent && preview.deadline_warning?.label && (
                <div className="px-2.5 py-1.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200 font-semibold">
                  {preview.deadline_warning.label}
                </div>
              )}
              <div className="text-slate-200 leading-relaxed">{preview.impact_summary}</div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] pt-1 border-t border-slate-800">
                <span className="text-slate-400">Reply fee</span>
                <span className="text-right font-mono text-emerald-300">$0.00</span>
                <span className="text-slate-400">Refund amount</span>
                <span className="text-right font-mono text-slate-100">{fmtCurrency(preview.financials?.refund_amount || 0)}</span>
                {preview.financials?.estimate_complete ? (
                  <>
                    <span className="text-slate-400">Estimated fee credit</span>
                    <span className="text-right font-mono text-emerald-300">{fmtCurrency(preview.financials?.estimated_fee_credit || 0)}</span>
                    <span className="text-slate-400">Unrecovered shipping loss</span>
                    <span className="text-right font-mono text-slate-100">{fmtCurrency(preview.financials?.unrecovered_shipping_loss || 0)}</span>
                    <span className="text-slate-400">Current profit</span>
                    <span className="text-right font-mono text-slate-100">{fmtCurrency(preview.financials?.original_net_profit || 0)}</span>
                    <span className="text-slate-400">Projected profit</span>
                    <span className="text-right font-mono text-amber-200 font-bold">{fmtCurrency(preview.financials?.projected_net_profit || 0)}</span>
                    <span className="text-slate-400">Profit change</span>
                    <span className={`text-right font-mono font-bold ${(preview.financials?.net_profit_impact || 0) < 0 ? 'text-red-300' : 'text-emerald-300'}`}>
                      {fmtCurrency(preview.financials?.net_profit_impact || 0)}
                    </span>
                  </>
                ) : (
                  <span className="col-span-2 text-amber-200 pt-1">Cost estimate incomplete (no local sale linked).</span>
                )}
              </div>
              <div className="text-[11px] text-slate-400">
                Your local sales ledger stays unchanged until you confirm settlement.
              </div>
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg bg-red-950/50 border border-red-500/40 text-red-200">{error}</div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-t border-slate-800 bg-slate-900/95">
          {family === 'payment_disputes' && (
            <a
              href={caseItem.seller_hub_evidence_url || caseItem.seller_hub_url || 'https://www.ebay.com/sh/ord/disputes'}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-cyan-300 hover:text-cyan-200"
            >
              <span>Upload evidence in Seller Hub</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          )}
          <div className="flex items-center gap-2 ml-auto">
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
                disabled={loadingPreview || !familyGranted || Boolean(messageValidationError)}
                className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {loadingPreview && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Preview impact
              </button>
            ) : (
              <button
                type="button"
                onClick={handleConfirmSend}
                disabled={applying || !actionsEnabled || !familyGranted || Boolean(messageValidationError)}
                className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-emerald-500 hover:bg-emerald-400 text-slate-950 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {applying && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Confirm & send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function ReturnsCasesTab({ refreshTick = 0, onMutated }) {
  const [typeFilter, setTypeFilter] = useState('all');
  const [cases, setCases] = useState([]);
  const [capabilities, setCapabilities] = useState({});
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [banner, setBanner] = useState(null);
  const [previewCase, setPreviewCase] = useState(null);
  const [responseCase, setResponseCase] = useState(null);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const reqIdRef = useRef(0);

  const loadCases = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await getOperationsCases({ status: 'all' });
      if (reqId === reqIdRef.current) {
        setCases(res.cases || []);
        setCapabilities(res.capabilities || {});
      }
    } catch (e) {
      if (reqId === reqIdRef.current) setError(e?.message || 'Could not load buyer requests.');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadCases();
  }, [loadCases, refreshTick]);

  const handleCheckRequests = async () => {
    setChecking(true);
    setError('');
    setBanner(null);
    try {
      const res = await syncOperationsBuyerRequests({ family: 'all' });
      if (Array.isArray(res?.cases)) setCases(res.cases);
      if (res?.capabilities) setCapabilities(res.capabilities);
      if (res?.probe_pending) {
        setBanner('Live eBay request sync will turn on after your store connection check is completed. Showing saved requests.');
      } else if (res?.degraded) {
        setBanner('Some request types are available after updating eBay permissions. Showing saved requests.');
      } else {
        setBanner('Checked buyer requests from eBay.');
      }
    } catch (e) {
      setError(e?.message || 'Could not check buyer requests right now.');
    } finally {
      setChecking(false);
    }
  };

  const familyCaps = capabilities?.buyer_requests || {};
  const anyUngranted = FAMILY_META.some(f => !familyCaps[f.key]);
  const actionsEnabled = Boolean(familyCaps?.actions_enabled);

  const { actionNeeded, waitingList, resolvedList } = useMemo(() => {
    const filtered = cases.filter(c => {
      if (typeFilter === 'all') return true;
      return resolveFamily(c) === typeFilter;
    });
    const action = [];
    const waiting = [];
    const resolved = [];
    for (const c of filtered) {
      const statusUpper = String(c?.case_status || '').toUpperCase();
      const isClosed = Boolean(c?.local_reconciled_at) || CLOSED_STATUS_SET.has(statusUpper);
      if (isClosed) {
        resolved.push(c);
      } else if (Number(c?.requires_action) === 1) {
        action.push(c);
      } else {
        waiting.push(c);
      }
    }
    action.sort(sortBySoonestDeadline);
    return { actionNeeded: action, waitingList: waiting, resolvedList: resolved };
  }, [cases, typeFilter]);

  const visibleResolved = historyExpanded || resolvedList.length <= 5
    ? resolvedList
    : resolvedList.slice(0, 5);

  const renderCard = (c) => {
    const family = resolveFamily(c);
    const familyGranted = Boolean(familyCaps[family]);
    const deadlineBadge = Number(c.requires_action) === 1 ? getDeadlineBadge(c) : null;
    const isClosed = Boolean(c.local_reconciled_at) || CLOSED_STATUS_SET.has(String(c.case_status || '').toUpperCase());

    return (
      <div
        key={c.id}
        className="rounded-xl p-3.5 bg-slate-900/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
              Number(c.requires_action) === 1 && !isClosed
                ? 'bg-red-500/20 text-red-200 border-red-500/40'
                : c.local_reconciled_at
                  ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                  : 'bg-amber-500/15 text-amber-200 border-amber-500/35'
            }`}>
              {formatCaseBadgeLabel(c.case_type, c.case_status)}
            </span>
            {deadlineBadge && (
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold border ${deadlineBadge.cls}`}>
                <Clock className="w-3 h-3" />
                <span>{deadlineBadge.label}</span>
              </span>
            )}
            {Number(c.requires_action) === 1 && !isClosed && (
              <span className="inline-flex items-center gap-1 text-[11px] font-bold text-red-300">
                <ShieldAlert className="w-3.5 h-3.5" /> Action needed
              </span>
            )}
            <span className="text-[11px] text-slate-400">{formatCaseSourceLabel(c.case_source)}</span>
          </div>

          <div className="text-sm font-semibold text-white break-words">
            {c.item_name || formatCaseReasonLabel(c.reason) || `Order ${c.ebay_order_id || 'not linked'}`}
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
            {c.response_due_at && <span>Respond by: <strong className="text-amber-200">{formatEasternDateTime(c.response_due_at)}</strong></span>}
            {c.local_reconciled_at && <span className="text-emerald-300">Settled locally {formatEasternDateTime(c.local_reconciled_at)}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
          {!isClosed && (
            <button
              type="button"
              onClick={() => setResponseCase(c)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/35 cursor-pointer"
            >
              <MessageSquare className="w-3.5 h-3.5" />
              <span>{familyGranted ? 'Preview response' : 'View options'}</span>
            </button>
          )}
          {!c.local_reconciled_at && (c.case_type === 'return' || c.case_type === 'refund' || c.case_type === 'cancellation') && (
            <button
              type="button"
              onClick={() => setPreviewCase(c)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 border border-amber-500/40 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Settle locally</span>
            </button>
          )}
          {family === 'payment_disputes' && (
            <a
              href={c.seller_hub_evidence_url || c.seller_hub_url || 'https://www.ebay.com/sh/ord/disputes'}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-slate-700 whitespace-nowrap"
            >
              <span>Upload evidence</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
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
    );
  };

  return (
    <div className="space-y-3 pb-8">
      <div className="p-3 rounded-xl bg-slate-900/75 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-200 leading-relaxed min-w-0">
          <strong className="text-white">Buyer Requests:</strong> Review returns, cancellations, missing items, and payment disputes in one place. Clicking a response opens a preview first and sends nothing until you confirm. Cost: <strong>$0.00 to check or reply</strong>; exact refund and payout impact is previewed before confirming.
        </p>
        <button
          type="button"
          onClick={handleCheckRequests}
          disabled={checking}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-500/40 whitespace-nowrap disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
          <span>{checking ? 'Checking...' : 'Check eBay requests'}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {FAMILY_META.map(f => {
          const granted = Boolean(familyCaps[f.key]);
          return (
            <span
              key={f.key}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                granted
                  ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              <span>{f.label}:</span>
              <span>{granted ? 'Connected' : PERMISSION_REQUIRED_COPY}</span>
            </span>
          );
        })}
        {anyUngranted && (
          <a
            href="/outpost/settings"
            className="text-[11px] font-semibold text-amber-300 hover:text-amber-200 underline ml-1"
          >
            Update eBay permissions in Settings
          </a>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: 'all', label: 'All' },
            { id: 'returns', label: 'Returns' },
            { id: 'cancellations', label: 'Cancellations' },
            { id: 'inquiries', label: 'Missing items' },
            { id: 'payment_disputes', label: 'Payment disputes' }
          ].map(t => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTypeFilter(t.id)}
              className={`px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                typeFilter === t.id
                  ? 'bg-amber-500/20 text-amber-200 border-amber-500/40'
                  : 'bg-slate-900 text-slate-300 border-slate-700/80 hover:border-slate-600'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="text-[11px] text-slate-400">
          Saved requests stay readable here at any time.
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
          <span>Loading buyer requests...</span>
        </div>
      ) : cases.length === 0 ? (
        <div className="p-8 text-center rounded-2xl border border-slate-800 bg-slate-900/50 text-slate-300 text-xs">
          <CheckCircle2 className="w-6 h-6 text-slate-400 mx-auto mb-2" />
          No return, cancellation, missing-item, or payment dispute requests saved yet.
        </div>
      ) : (
        <div className="space-y-4">
          <section className="space-y-2">
            <h3 className="text-xs font-black uppercase tracking-wide text-red-300 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>Action needed ({actionNeeded.length})</span>
            </h3>
            {actionNeeded.length === 0 ? (
              <div className="p-3 rounded-xl border border-slate-800 bg-slate-900/40 text-xs text-slate-400">
                No requests need your reply right now.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5">{actionNeeded.map(renderCard)}</div>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-xs font-black uppercase tracking-wide text-amber-200 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              <span>Waiting on buyer or eBay ({waitingList.length})</span>
            </h3>
            {waitingList.length === 0 ? (
              <div className="p-3 rounded-xl border border-slate-800 bg-slate-900/40 text-xs text-slate-400">
                Nothing currently waiting on the buyer or eBay.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5">{waitingList.map(renderCard)}</div>
            )}
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-black uppercase tracking-wide text-slate-300 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Resolved history ({resolvedList.length})</span>
              </h3>
              {resolvedList.length > 5 && (
                <button
                  type="button"
                  onClick={() => setHistoryExpanded(v => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-300 hover:text-amber-200 cursor-pointer"
                >
                  <span>{historyExpanded ? 'Show fewer' : `Show all ${resolvedList.length}`}</span>
                  {historyExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
            {resolvedList.length === 0 ? (
              <div className="p-3 rounded-xl border border-slate-800 bg-slate-900/40 text-xs text-slate-400">
                No resolved requests in this filter.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5">{visibleResolved.map(renderCard)}</div>
            )}
          </section>
        </div>
      )}

      <BuyerRequestResponseModal
        isOpen={Boolean(responseCase)}
        caseItem={responseCase}
        familyGranted={responseCase ? Boolean(familyCaps[resolveFamily(responseCase)]) : false}
        actionsEnabled={actionsEnabled}
        onClose={() => setResponseCase(null)}
        onApplied={(res) => {
          setBanner(res?.message || 'Response sent to eBay.');
          loadCases();
          onMutated?.();
        }}
      />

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
