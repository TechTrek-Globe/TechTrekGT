import React, { useState, useMemo } from 'react';
import { X, Copy, Check, Share2, ExternalLink } from 'lucide-react';
import { formatCurrency, convertCurrency, DEFAULT_CURRENCY } from '../../utils/expenseLedger';

const HANDLES_STORAGE_KEY = 'wayfinder_payment_handles_v1';

function loadSavedHandles() {
  try {
    const raw = localStorage.getItem(HANDLES_STORAGE_KEY);
    return raw ? JSON.parse(raw) : { venmo: '', paypal: '', zelle: '', revolut: '' };
  } catch {
    return { venmo: '', paypal: '', zelle: '', revolut: '' };
  }
}

export function ShareSettleModal({
  isOpen,
  onClose,
  transfer,
  displayCurrency = 'USD',
  plnPerUnit = {},
  tripLabel = 'Poland Christmas 2026'
}) {
  const [handles, setHandles] = useState(loadSavedHandles);
  const [copied, setCopied] = useState(false);

  const handleChange = (key, val) => {
    setHandles((prev) => {
      const next = { ...prev, [key]: val };
      try {
        localStorage.setItem(HANDLES_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  };

  const summaryText = useMemo(() => {
    if (!transfer) return '';
    const cur = transfer.currency || displayCurrency || DEFAULT_CURRENCY;
    const altCur = cur === 'PLN' ? 'USD' : 'PLN';
    const altAmt = convertCurrency(transfer.amount, cur, altCur, plnPerUnit);
    const lines = [
      `${tripLabel} Settle-Up Summary`,
      `${transfer.fromUserName} owes ${transfer.toUserName}: ${formatCurrency(transfer.amount, cur)} (approx. ${formatCurrency(altAmt, altCur)})`,
    ];

    const paymentLines = [];
    if (handles.venmo?.trim()) paymentLines.push(`Venmo: ${handles.venmo.trim()}`);
    if (handles.paypal?.trim()) paymentLines.push(`PayPal: ${handles.paypal.trim()}`);
    if (handles.zelle?.trim()) paymentLines.push(`Zelle: ${handles.zelle.trim()}`);
    if (handles.revolut?.trim()) paymentLines.push(`Revolut: ${handles.revolut.trim()}`);
    if (paymentLines.length > 0) {
      lines.push('Payment options:', ...paymentLines);
    }
    return lines.join('\n');
  }, [transfer, displayCurrency, plnPerUnit, tripLabel, handles]);

  const venmoUrl = useMemo(() => {
    const clean = (handles.venmo || '').trim().replace(/^@/, '');
    if (!clean || !transfer) return null;
    const note = encodeURIComponent(`${tripLabel} settle-up`);
    return `https://venmo.com/${encodeURIComponent(clean)}?txn=pay&amount=${encodeURIComponent(Number(transfer.amount || 0).toFixed(2))}&note=${note}`;
  }, [handles.venmo, transfer, tripLabel]);

  const paypalUrl = useMemo(() => {
    const clean = (handles.paypal || '').trim().replace(/^@/, '');
    if (!clean || !transfer) return null;
    return `https://paypal.me/${encodeURIComponent(clean)}/${encodeURIComponent(Number(transfer.amount || 0).toFixed(2))}${encodeURIComponent(transfer.currency || 'USD')}`;
  }, [handles.paypal, transfer]);

  if (!isOpen || !transfer) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in overflow-y-auto">
      <div className="glass-panel w-full max-w-md max-h-[90dvh] overflow-y-auto p-5 sm:p-6 rounded-3xl border border-sky-500/30 bg-slate-900 shadow-2xl space-y-4 my-auto">
        <div className="flex items-center justify-between border-b border-white/10 pb-3">
          <h3 className="text-base sm:text-lg font-black text-white flex items-center space-x-2">
            <Share2 className="w-5 h-5 text-sky-400" />
            <span>Share Settle-Up Card</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close share modal"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white rounded-full hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <pre className="p-3.5 rounded-2xl bg-slate-950 border border-white/10 text-xs text-slate-200 font-mono whitespace-pre-wrap leading-relaxed">
          {summaryText}
        </pre>

        <div className="space-y-2.5">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block">
            Optional Payment Handles (saved on this device)
          </span>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={handles.venmo}
              onChange={(e) => handleChange('venmo', e.target.value)}
              placeholder="Venmo @handle"
              className="px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-base sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
            />
            <input
              type="text"
              value={handles.paypal}
              onChange={(e) => handleChange('paypal', e.target.value)}
              placeholder="PayPal.me username"
              className="px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-base sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
            />
            <input
              type="text"
              value={handles.zelle}
              onChange={(e) => handleChange('zelle', e.target.value)}
              placeholder="Zelle email / phone"
              className="px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-base sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
            />
            <input
              type="text"
              value={handles.revolut}
              onChange={(e) => handleChange('revolut', e.target.value)}
              placeholder="Revolut @tag"
              className="px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-base sm:text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-400"
            />
          </div>
        </div>

        {(venmoUrl || paypalUrl) && (
          <div className="flex flex-wrap gap-2">
            {venmoUrl && (
              <a
                href={venmoUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 text-xs font-bold inline-flex items-center space-x-1.5"
              >
                <span>Open Venmo</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
            {paypalUrl && (
              <a
                href={paypalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-1.5 rounded-xl bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-300 text-xs font-bold inline-flex items-center space-x-1.5"
              >
                <span>Open PayPal</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        )}

        <div className="pt-1 flex items-center justify-end space-x-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-2 min-h-[44px] rounded-xl text-slate-400 hover:text-white text-xs cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="px-4 py-2 min-h-[44px] rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold text-xs flex items-center space-x-1.5 shadow-md cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied!' : 'Copy Summary'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
