import React, { useState, useMemo, useRef, useEffect } from 'react';
import {
  Info, Plus, CheckCircle2, CreditCard, Receipt, ChevronDown, ChevronUp,
  Plane, Building, Train, Utensils, ShoppingBag, Share2, Mail
} from 'lucide-react';
import {
  formatCurrency,
  computePersonCategoryBreakdown,
  computePersonPaymentMethods,
  buildNetFormula
} from '../../utils/expenseLedger';

const CATEGORY_ICONS = {
  flight: Plane,
  lodging: Building,
  transit: Train,
  activity: ShoppingBag,
  dining: Utensils,
  market: ShoppingBag,
  other: Receipt
};

const CATEGORY_LABELS = {
  flight: 'Flights',
  lodging: 'Hotels',
  transit: 'Rail/Trans',
  activity: 'Activities',
  dining: 'Dining',
  market: 'Markets',
  other: 'Other'
};

const CATEGORY_COLORS = {
  flight: 'text-sky-400 bg-sky-500/15 border-sky-500/30',
  lodging: 'text-emerald-400 bg-emerald-500/15 border-emerald-500/30',
  transit: 'text-amber-400 bg-amber-500/15 border-amber-500/30',
  activity: 'text-violet-400 bg-violet-500/15 border-violet-500/30',
  dining: 'text-orange-400 bg-orange-500/15 border-orange-500/30',
  market: 'text-purple-400 bg-purple-500/15 border-purple-500/30',
  other: 'text-slate-400 bg-slate-500/15 border-slate-500/30'
};

const CATEGORY_ORDER = ['flight', 'lodging', 'transit', 'activity', 'dining', 'market', 'other'];

export function PersonLedgerTab({
  person,
  balance,
  transfers = [],
  expenses = [],
  displayCurrency = 'USD',
  plnPerUnit = {},
  currentUserId,
  isViewer = false,
  totalExpeditionInDisplay = 0,
  itemFilter = 'all',
  onItemFilterChange,
  onAddExpenseForPerson,
  onSettleTransfer,
  onShareTransfer,
  onEmailPerson,
  isEmailing = false,
  onOpenSettleTab,
  children
}) {
  const [isTooltipOpen, setIsTooltipOpen] = useState(false);
  const [showBreakdownsMobile, setShowBreakdownsMobile] = useState(false);
  const tooltipRef = useRef(null);

  useEffect(() => {
    function handleOutside(e) {
      if (tooltipRef.current && !tooltipRef.current.contains(e.target)) {
        setIsTooltipOpen(false);
      }
    }
    function handleEsc(e) {
      if (e.key === 'Escape') setIsTooltipOpen(false);
    }
    if (isTooltipOpen) {
      document.addEventListener('mousedown', handleOutside);
      document.addEventListener('keydown', handleEsc);
    }
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [isTooltipOpen]);

  const bal = balance || { id: person.id, name: person.name, paid: 0, owed: 0, net: 0, settlementsPaid: 0, settlementsReceived: 0 };
  const formula = useMemo(() => buildNetFormula(bal, displayCurrency), [bal, displayCurrency]);
  const catBreakdown = useMemo(
    () => computePersonCategoryBreakdown(expenses, person.id, displayCurrency, plnPerUnit),
    [expenses, person.id, displayCurrency, plnPerUnit]
  );
  const paymentMethods = useMemo(
    () => computePersonPaymentMethods(expenses, person.id, displayCurrency, plnPerUnit),
    [expenses, person.id, displayCurrency, plnPerUnit]
  );

  const firstName = (person.name || 'Traveler').split(' ')[0];
  const initials = (person.name || 'T').split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();
  const isCurrentUser = person.id === currentUserId;

  const fairSharePct = totalExpeditionInDisplay > 0
    ? Math.min(100, Math.round((bal.owed / totalExpeditionInDisplay) * 1000) / 10)
    : 0;
  const paidPct = totalExpeditionInDisplay > 0
    ? Math.min(100, Math.round((bal.paid / totalExpeditionInDisplay) * 1000) / 10)
    : 0;

  // Transfers involving this person (supports 2+ travelers dynamically)
  const outgoingTransfers = transfers.filter((t) => t.fromUserId === person.id);
  const incomingTransfers = transfers.filter((t) => t.toUserId === person.id);
  const primaryTransfer = outgoingTransfers[0] || incomingTransfers[0] || null;

  const directionLabel = useMemo(() => {
    if (bal.net > 0.01) {
      if (incomingTransfers.length === 1) {
        return `Owed by ${incomingTransfers[0].fromUserName.split(' ')[0]}`;
      }
      if (incomingTransfers.length > 1) {
        return `Owed by ${incomingTransfers.length} travelers`;
      }
      return 'Owed by group';
    }
    if (bal.net < -0.01) {
      if (outgoingTransfers.length === 1) {
        return `Owes ${outgoingTransfers[0].toUserName.split(' ')[0]}`;
      }
      if (outgoingTransfers.length > 1) {
        return `Owes ${outgoingTransfers.length} travelers`;
      }
      return 'Owes group';
    }
    return 'Fully Settled';
  }, [bal.net, incomingTransfers, outgoingTransfers]);

  return (
    <div className="space-y-4 animate-fade-in">
      {/* Compact Identity & Action Header */}
      <div className="p-4 sm:p-5 rounded-2xl glass-panel border border-amber-500/25 bg-slate-900/80 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center space-x-3">
            <div className={`w-11 h-11 rounded-2xl flex items-center justify-center font-black text-sm border shadow-md shrink-0 ${
              isCurrentUser
                ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                : 'bg-sky-500/20 border-sky-500/40 text-sky-300'
            }`}>
              {initials}
            </div>
            <div>
              <div className="flex items-center space-x-2 flex-wrap">
                <h3 className="text-base sm:text-lg font-black text-white leading-tight">{person.name}</h3>
                {isCurrentUser && (
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/20 border border-amber-500/30 text-amber-300 text-[10px] font-bold">
                    You
                  </span>
                )}
                {person.role && (
                  <span className="px-1.5 py-0.5 rounded bg-white/5 border border-white/15 text-slate-300 text-[10px] font-semibold capitalize">
                    {person.role}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {directionLabel} ({fairSharePct}% share of {formatCurrency(totalExpeditionInDisplay, displayCurrency)} trip)
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 relative">
            <button
              type="button"
              onClick={() => setIsTooltipOpen((prev) => !prev)}
              className="p-2 min-h-[38px] min-w-[38px] flex items-center justify-center rounded-xl bg-white/5 hover:bg-white/10 text-slate-300 hover:text-amber-300 border border-white/10 cursor-pointer"
              title="View net balance math formula"
              aria-label="View net balance math formula"
            >
              <Info className="w-4 h-4" />
            </button>

            {isTooltipOpen && (
              <div
                ref={tooltipRef}
                className="absolute right-0 top-11 z-30 w-72 max-w-[calc(100vw-2.5rem)] p-3.5 rounded-2xl bg-slate-900 border border-amber-500/40 shadow-2xl text-xs space-y-2"
              >
                <div className="flex items-center justify-between pb-1.5 border-b border-white/10 font-bold text-white">
                  <span>Balance Math Formula</span>
                  <button
                    type="button"
                    onClick={() => setIsTooltipOpen(false)}
                    className="text-slate-400 hover:text-white cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
                <div className="space-y-1 font-mono text-[11px]">
                  <div className="flex justify-between text-sky-300">
                    <span>+ Paid Out-of-Pocket:</span>
                    <strong>{formula.paid}</strong>
                  </div>
                  <div className="flex justify-between text-purple-300">
                    <span>- Fair Share Liability:</span>
                    <strong>{formula.share}</strong>
                  </div>
                  {bal.settlementsPaid > 0 && (
                    <div className="flex justify-between text-emerald-300">
                      <span>+ Settlements Sent:</span>
                      <strong>{formula.sent}</strong>
                    </div>
                  )}
                  {bal.settlementsReceived > 0 && (
                    <div className="flex justify-between text-amber-300">
                      <span>- Settlements Received:</span>
                      <strong>{formula.received}</strong>
                    </div>
                  )}
                  <div className="pt-1.5 border-t border-white/10 flex justify-between font-bold text-white text-xs">
                    <span>= Net Position:</span>
                    <span className={formula.isPositive ? 'text-emerald-400' : formula.isNegative ? 'text-amber-400' : 'text-slate-300'}>
                      {formula.net}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 3-Card KPI Row (2+1 on mobile, 3 equal on sm+) */}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <div className="p-3.5 rounded-xl bg-sky-950/25 border border-sky-500/25 space-y-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-sky-400 block">Total Paid</span>
            <div className="text-lg sm:text-xl font-black font-mono text-white">
              {formatCurrency(bal.paid, displayCurrency)}
            </div>
            <span className="text-[11px] text-slate-400 block">{paidPct}% fronted</span>
          </div>

          <div className="p-3.5 rounded-xl bg-purple-950/25 border border-purple-500/25 space-y-1">
            <span className="text-[10px] font-bold uppercase tracking-wider text-purple-400 block">Fair Share</span>
            <div className="text-lg sm:text-xl font-black font-mono text-white">
              {formatCurrency(bal.owed, displayCurrency)}
            </div>
            <span className="text-[11px] text-slate-400 block">{fairSharePct}% of trip</span>
          </div>

          <div className={`col-span-2 sm:col-span-1 p-3.5 rounded-xl border space-y-1 ${
            bal.net > 0.01
              ? 'bg-emerald-950/25 border-emerald-500/30'
              : bal.net < -0.01
                ? 'bg-amber-950/25 border-amber-500/30'
                : 'bg-slate-950/60 border-white/10'
          }`}>
            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-300 block">Net Balance</span>
            <div className={`text-lg sm:text-xl font-black font-mono ${
              bal.net > 0.01 ? 'text-emerald-400' : bal.net < -0.01 ? 'text-amber-400' : 'text-slate-300'
            }`}>
              {bal.net > 0.01 ? `+${formatCurrency(bal.net, displayCurrency)}` : formatCurrency(bal.net, displayCurrency)}
            </div>
            <span className="text-[11px] text-slate-400 block">{directionLabel}</span>
          </div>
        </div>

        {/* 1-Click Action Bar */}
        <div className="flex flex-wrap items-center gap-2 pt-1 print:hidden">
          {!isViewer && outgoingTransfers.length === 1 && (
            <button
              type="button"
              onClick={() => onSettleTransfer?.(outgoingTransfers[0])}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center space-x-1.5 shadow-sm cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Settle Up ({formatCurrency(outgoingTransfers[0].amount, outgoingTransfers[0].currency)})</span>
            </button>
          )}
          {!isViewer && outgoingTransfers.length > 1 && (
            <button
              type="button"
              onClick={onOpenSettleTab}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center space-x-1.5 shadow-sm cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>View {outgoingTransfers.length} Transfers</span>
            </button>
          )}
          {!isViewer && incomingTransfers.length === 1 && outgoingTransfers.length === 0 && (
            <button
              type="button"
              onClick={() => onSettleTransfer?.(incomingTransfers[0])}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-300 font-bold text-xs flex items-center space-x-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Record Received ({formatCurrency(incomingTransfers[0].amount, incomingTransfers[0].currency)})</span>
            </button>
          )}
          {!isViewer && (
            <button
              type="button"
              onClick={() => onAddExpenseForPerson?.(person.id)}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-white/5 hover:bg-white/10 border border-white/15 text-white font-bold text-xs flex items-center space-x-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4 text-amber-400" />
              <span>Add Paid by {firstName}</span>
            </button>
          )}
          {primaryTransfer && (
            <button
              type="button"
              onClick={() => onShareTransfer?.(primaryTransfer)}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-300 font-bold text-xs flex items-center space-x-1.5 cursor-pointer"
            >
              <Share2 className="w-3.5 h-3.5" />
              <span>Share Card</span>
            </button>
          )}
          {!isViewer && onEmailPerson && (
            <button
              type="button"
              onClick={() => onEmailPerson(person)}
              disabled={isEmailing}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/35 text-purple-200 font-bold text-xs flex items-center space-x-1.5 cursor-pointer disabled:opacity-50"
              title={`Email full colored expense summary to ${person.name}`}
            >
              <Mail className="w-3.5 h-3.5 text-purple-300" />
              <span>{isEmailing ? 'Sending...' : `Email ${firstName}`}</span>
            </button>
          )}
        </div>

        {/* Mobile Toggle for Breakdowns (expanded on sm+) */}
        <button
          type="button"
          onClick={() => setShowBreakdownsMobile((prev) => !prev)}
          className="sm:hidden w-full py-2 px-3 rounded-xl bg-slate-950/70 border border-white/10 flex items-center justify-between text-xs font-bold text-slate-300 cursor-pointer"
        >
          <span>Category &amp; Payment Instrument Breakdown</span>
          {showBreakdownsMobile ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
        </button>

        {/* Category & Payment Breakdowns */}
        <div className={`${showBreakdownsMobile ? 'grid' : 'hidden sm:grid'} grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-white/10`}>
          <div className="space-y-2">
            <span className="text-xs font-bold text-slate-300 flex items-center space-x-1.5">
              <Receipt className="w-3.5 h-3.5 text-amber-400" />
              <span>Category Spending &amp; Share</span>
            </span>
            <div className="space-y-1.5">
              {CATEGORY_ORDER.map((catKey) => {
                const Icon = CATEGORY_ICONS[catKey] || Receipt;
                const label = CATEGORY_LABELS[catKey] || 'Other';
                const badgeStyle = CATEGORY_COLORS[catKey] || CATEGORY_COLORS.other;
                const catData = catBreakdown[catKey] || { paidByPerson: 0, shareOwed: 0 };
                if (catData.paidByPerson === 0 && catData.shareOwed === 0) return null;
                return (
                  <div key={catKey} className="p-2 rounded-xl bg-slate-950/70 border border-white/5 flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center space-x-1.5 min-w-0">
                      <div className={`p-1 rounded-md border shrink-0 ${badgeStyle}`}>
                        <Icon className="w-3 h-3" />
                      </div>
                      <span className="font-bold text-slate-200 truncate">{label}</span>
                    </div>
                    <div className="flex items-center space-x-2 font-mono text-[11px] shrink-0">
                      <span className="text-sky-300">Paid {formatCurrency(catData.paidByPerson, displayCurrency)}</span>
                      <span className="text-slate-400">|</span>
                      <span className="text-purple-300">Share {formatCurrency(catData.shareOwed, displayCurrency)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <span className="text-xs font-bold text-slate-300 flex items-center space-x-1.5">
              <CreditCard className="w-3.5 h-3.5 text-sky-400" />
              <span>Payment Instruments Used by {firstName}</span>
            </span>
            {paymentMethods.length === 0 ? (
              <div className="text-[11px] text-slate-400 p-3 rounded-xl bg-slate-950/60 border border-white/5 italic text-center">
                No direct charges recorded under {firstName}.
              </div>
            ) : (
              <div className="space-y-1.5">
                {paymentMethods.map((pm) => (
                  <div key={pm.method} className="p-2.5 rounded-xl bg-slate-950/70 border border-white/5 flex items-center justify-between text-xs">
                    <div>
                      <span className="font-bold text-slate-200">{pm.method}</span>
                      <span className="text-[10px] text-slate-400 ml-1.5">
                        ({pm.count} {pm.count === 1 ? 'charge' : 'charges'})
                      </span>
                    </div>
                    <span className="font-mono font-bold text-white">
                      {formatCurrency(pm.totalPaid, displayCurrency)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Person-Scoped Item Filters */}
      <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none pb-1">
        {[
          { id: 'all', label: `All (${firstName})` },
          { id: 'paid_by', label: `Paid by ${firstName}` },
          { id: 'outstanding', label: 'Outstanding' },
          { id: 'settled', label: 'Settled' },
        ].map((opt) => (
          <button
            key={opt.id}
            type="button"
            onClick={() => onItemFilterChange?.(opt.id)}
            className={`px-3 py-1.5 min-h-[38px] rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer border ${
              itemFilter === opt.id
                ? 'bg-amber-500 text-slate-950 border-amber-400 shadow-sm'
                : 'bg-slate-900/70 text-slate-300 border-white/10 hover:text-white hover:bg-white/5'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {children}
    </div>
  );
}
