import React from 'react';
import { Sparkles, ArrowRight, CheckCircle2, CreditCard, RotateCcw, Share2, Mail } from 'lucide-react';
import { formatCurrency } from '../../utils/expenseLedger';

export function SettleUpTab({
  transfers = [],
  directTransfers = [],
  settlements = [],
  settleMethodMap = {},
  isViewer = false,
  onSettleTransfer,
  onShareTransfer,
  onEmailPerson,
  emailingUserId = null,
  onUndoSettlement
}) {
  const savedCount = Math.max(0, directTransfers.length - transfers.length);

  return (
    <div className="space-y-6 animate-fade-in">
      {/* Simplified Minimum-Transfer Plan */}
      <div className="p-4 sm:p-5 rounded-2xl glass-panel border border-amber-500/30 bg-gradient-to-r from-amber-500/10 via-slate-900 to-slate-950 shadow-lg space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2 text-amber-300">
            <Sparkles className="w-5 h-5 text-amber-400" />
            <h3 className="text-sm sm:text-base font-bold">Minimum-Transfers Settle-Up Plan</h3>
          </div>
          {savedCount > 0 ? (
            <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[11px] font-bold">
              Simplified: {directTransfers.length} direct reduced to {transfers.length}
            </span>
          ) : transfers.length > 0 ? (
            <span className="px-2.5 py-1 rounded-full bg-white/5 border border-white/15 text-slate-300 text-[11px] font-semibold">
              {transfers.length} {transfers.length === 1 ? 'transfer' : 'transfers'} remaining
            </span>
          ) : null}
        </div>

        {transfers.length === 0 ? (
          <div className="p-6 rounded-xl bg-emerald-950/20 border border-emerald-500/25 text-center space-y-1.5">
            <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
            <p className="text-sm font-bold text-white">Everyone is completely settled up!</p>
            <p className="text-xs text-slate-400">Zero outstanding balances remain across the group.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {transfers.map((tx) => (
              <div
                key={tx.id}
                className="p-4 rounded-xl bg-slate-950/85 border border-white/10 flex flex-col gap-3 shadow-inner"
              >
                <div className="flex items-center space-x-2.5">
                  <div className="p-2 rounded-xl bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0">
                    <CreditCard className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs sm:text-sm font-bold text-white flex flex-wrap items-center gap-1.5">
                      <span className="text-amber-300">{tx.fromUserName}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="text-emerald-400">{tx.toUserName}</span>
                    </div>
                    <div className="text-lg font-black font-mono text-white mt-0.5">
                      {formatCurrency(tx.amount, tx.currency)}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 print:hidden">
                  {!isViewer && (
                    <button
                      type="button"
                      onClick={() => onSettleTransfer?.(tx)}
                      className="flex-1 min-h-[40px] px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-300 font-bold text-xs flex items-center justify-center space-x-1.5 transition-all cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Record Payment</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onShareTransfer?.(tx)}
                    className="min-h-[40px] px-3 py-1.5 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 font-bold text-xs flex items-center justify-center space-x-1.5 transition-all cursor-pointer"
                  >
                    <Share2 className="w-3.5 h-3.5" />
                    <span>Share</span>
                  </button>
                  {!isViewer && onEmailPerson && (
                    <button
                      type="button"
                      onClick={() => onEmailPerson({ id: tx.fromUserId, name: tx.fromUserName })}
                      disabled={emailingUserId === tx.fromUserId}
                      className="min-h-[40px] px-3 py-1.5 rounded-xl bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/35 text-purple-200 font-bold text-xs flex items-center justify-center space-x-1.5 transition-all cursor-pointer disabled:opacity-50"
                      title={`Email colored expense summary to ${tx.fromUserName}`}
                    >
                      <Mail className="w-3.5 h-3.5 text-purple-300" />
                      <span>{emailingUserId === tx.fromUserId ? 'Sending...' : 'Email'}</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Settlement Payment Log */}
      <div className="space-y-3">
        <h4 className="text-xs font-bold text-slate-300 uppercase tracking-wider flex items-center space-x-1.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          <span>Settlement Payment Log ({settlements.length})</span>
        </h4>

        {settlements.length === 0 ? (
          <div className="p-6 rounded-2xl bg-slate-900/50 border border-white/10 text-center text-xs text-slate-400">
            No settlement payments recorded yet.
          </div>
        ) : (
          <div className="space-y-2">
            {settlements.map((s) => (
              <div
                key={s.id}
                className="p-3.5 rounded-xl bg-slate-950/70 border border-white/10 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 text-xs text-slate-300"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span className="font-bold text-amber-300">{s.from_user_name}</span>
                    <span>{s.method === 'both_paid_separately' ? 'settled with' : 'paid'}</span>
                    <span className="font-bold text-emerald-400">{s.to_user_name}</span>
                    <span className="text-slate-400">via {settleMethodMap[s.method] || s.method || 'Cash'}</span>
                  </div>
                  <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-x-2">
                    {s.settled_date && <span className="font-mono">{s.settled_date}</span>}
                    {s.notes && <span className="italic truncate">{s.notes}</span>}
                  </div>
                </div>
                <div className="flex items-center space-x-2 shrink-0">
                  <div className="font-mono font-bold text-white text-sm">
                    {formatCurrency(s.amount, s.currency)}
                  </div>
                  {!isViewer && (
                    <button
                      type="button"
                      onClick={() => onUndoSettlement?.(s.id)}
                      className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer print:hidden"
                      title="Undo this settlement payment"
                      aria-label="Undo settlement payment"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
