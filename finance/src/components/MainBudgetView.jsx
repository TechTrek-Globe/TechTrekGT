import React, { useState } from 'react';
import { useBudget } from '../context/BudgetContext';
import { ReceiptText, Plus, Filter } from 'lucide-react';
import { InlineEdit } from './InlineEdit';
import { formatBillDueMonths, toPerPaycheckBudgetAmount } from '../utils/paydayUtils';
import { summarizeAccountBillsForMonth } from '../utils/ledgerEngine';
import { round2, fmtMoney } from '../utils/formatters';

export function MainBudgetView({ onNavigateView }) {
  const {
    budget,
    setIsSettingsOpen,
    setSettingsTab,
    getBillMonthlyCost,
    getBillPersonMonthlyPortion,
    updateBill,
    getDailyMatrix,
    matrixVersion,
    lineItems,
    transactions
  } = useBudget();

  const [selectedAccountId, setSelectedAccountId] = useState('all');
  const today = new Date();
  const currentMonthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const dailyMatrixObj = getDailyMatrix ? getDailyMatrix() : {};

  const displayedAccounts = selectedAccountId === 'all'
    ? budget.accounts
    : budget.accounts.filter((/** @type {any} */ a) => a.id === selectedAccountId);

  return (
    <div className="space-y-6 animate-fade-in pb-16 pt-3">

      {/* Header with Account Filter & Add Bill Button */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 bg-slate-950/80 p-4 rounded-2xl border border-slate-800 shadow-lg backdrop-blur">
        <div>
          <h2 className="text-xl font-black text-slate-100 flex items-center gap-2">
            <ReceiptText className="w-5 h-5 text-blue-400" />
            Bills
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Click any <span className="text-blue-400 font-medium">name</span>,{' '}
            <span className="text-blue-400 font-medium">amount</span>, or{' '}
            <span className="text-blue-400 font-medium">due day</span> to edit inline
          </p>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          {/* Account Filter Selector */}
          <div className="flex items-center gap-2 bg-slate-900 hover:bg-slate-850 px-3 py-1.5 rounded-xl border border-slate-700 shadow-sm text-xs transition-colors">
            <Filter className="w-3.5 h-3.5 text-blue-400" />
            <select
              value={selectedAccountId}
              onChange={e => setSelectedAccountId(e.target.value)}
              className="bg-transparent text-xs font-bold text-slate-100 focus:outline-none cursor-pointer"
            >
              <option value="all" className="bg-slate-900 text-slate-100 py-1">All Accounts Combined</option>
              {budget.accounts.map((/** @type {any} */ acc) => (
                <option key={acc.id} value={acc.id} className="bg-slate-900 text-slate-100 py-1">{acc.name}</option>
              ))}
            </select>
          </div>

          <button
            onClick={() => {
              setSettingsTab('bills');
              if (onNavigateView) {
                onNavigateView('settings');
              } else {
                window.history.pushState({}, '', '/finance/settings');
                window.dispatchEvent(new PopStateEvent('popstate'));
              }
            }}
            className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold shadow-md shadow-blue-600/20 transition-all cursor-pointer active:scale-95"
          >
            <Plus className="w-4 h-4" />
            Add / Edit Bills
          </button>
        </div>
      </div>

      {/* Per-account tables with Sticky Headers */}
      {displayedAccounts.map((/** @type {any} */ account) => {
        const accountBills = budget.bills.filter((/** @type {any} */ b) => b.accountId === account.id && !b.isArchived);
        if (accountBills.length === 0 && selectedAccountId === 'all') return null;
        const accountTotal = round2(accountBills.reduce((/** @type {number} */ sum, /** @type {any} */ b) => round2(sum + getBillMonthlyCost(b)), 0));
        const monthSummary = summarizeAccountBillsForMonth({
          bills: accountBills,
          accountId: account.id,
          monthKey: currentMonthKey,
          dailyMatrix: dailyMatrixObj,
          lineItems: lineItems || [],
          transactions: transactions || [],
          todayStr
        });
        const billStateMap = new Map(monthSummary.items.map(it => [it.billId, it]));

        const accountPeople = (account.enabledEarners && Array.isArray(account.enabledEarners) && account.enabledEarners.length > 0)
          ? budget.people.filter((/** @type {any} */ p) => account.enabledEarners.includes(p.id))
          : budget.people;

        return (
          <div key={account.id} className="space-y-3" data-matrix-version={matrixVersion}>
            <div className="flex items-center justify-between px-1 flex-wrap gap-2">
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-blue-500" />
                <h3 className="text-sm font-bold text-slate-200">{account.name}</h3>
                <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 capitalize">{account.type}</span>
              </div>
              <div className="flex items-center gap-3 text-xs">
                <span className="px-2 py-0.5 rounded-md bg-slate-900 border border-slate-800 text-[10px] font-mono text-slate-300">
                  Paid: <span className="text-emerald-400 font-bold">{monthSummary.paidCount}</span> ({fmtMoney(monthSummary.actualTotal)}) | Unpaid: <span className="text-amber-300 font-bold">{monthSummary.unpaidCount}</span>
                </span>
                <span className="text-slate-400">
                  Subtotal: <span className="font-bold text-rose-400 font-mono">${accountTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}/mo</span>
                </span>
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800 glass-panel relative shadow-xl">
              <table className="w-full min-w-[920px] text-left text-xs text-slate-300 border-separate border-spacing-0">
                {/* Sticky Header Row */}
                <thead className="sticky top-0 z-30 bg-slate-950 text-slate-200 uppercase font-bold text-[10px] tracking-wider shadow-md">
                  <tr>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-l-2 border-r border-amber-400 border-r-slate-800/80 rounded-l-lg text-left text-slate-200">Bill Name</th>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-right text-slate-200">Monthly Amount</th>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-right text-slate-200" title="Baseline 2 paychecks/month (Monthly / 2)">Bi-Weekly (Per Pay)</th>
                    {accountPeople.map((/** @type {any} */ p) => (
                      <th key={p.id} className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-right text-emerald-300">{p.name.split(' ')[0]} Portion</th>
                    ))}
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-center text-slate-200">Due Day</th>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-left text-slate-200">Payment Notes</th>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r border-amber-400 border-r-slate-800/80 text-left text-slate-200">Bank Match Names</th>
                    <th className="p-3.5 sticky top-0 z-30 bg-slate-950 border-t-2 border-b-2 border-r-2 border-amber-400 rounded-r-lg text-left text-slate-200">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {accountBills.length === 0 ? (
                    <tr>
                      <td colSpan={7 + accountPeople.length} className="p-8 text-center text-slate-500 italic border-b border-slate-800/80">
                        No active bills assigned to this account.
                      </td>
                    </tr>
                  ) : (
                    accountBills.map((/** @type {any} */ bill) => {
                      const monthlyCost  = round2(getBillMonthlyCost(bill));
                      const biWeeklyCost = toPerPaycheckBudgetAmount(monthlyCost, 'bi-weekly');
                      const bState = billStateMap.get(bill.id);

                      return (
                        <tr key={bill.id} className="hover:bg-slate-900/40 transition-colors group/row">

                          {/* Bill Name - inline editable */}
                          <td className="p-3.5 text-left font-semibold border-b border-r border-slate-800/80">
                            <div className="flex items-center justify-start gap-2 flex-wrap">
                              <InlineEdit
                                value={bill.name}
                                type="text"
                                onCommit={(/** @type {string} */ v) => updateBill(bill.id, { name: v })}
                                className="text-slate-200 font-semibold text-xs justify-start text-left !w-auto pr-4"
                              />
                              {bState?.status === 'paid' && (
                                <span className="text-[9px] bg-emerald-950/80 text-emerald-300 border border-emerald-800/60 px-1.5 py-0.2 rounded font-sans font-semibold">
                                  Paid {fmtMoney(bState.actualAmount)}
                                </span>
                              )}
                              {bState?.status === 'unpaid_planned' && (
                                <span className="text-[9px] bg-amber-950/80 text-amber-300 border border-amber-700/60 px-1.5 py-0.2 rounded font-sans font-semibold">
                                  Unpaid Planned
                                </span>
                              )}
                              {bState?.status === 'planned' && (
                                <span className="text-[9px] bg-slate-900 text-slate-400 border border-slate-700 px-1.5 py-0.2 rounded font-sans font-semibold">
                                  Planned
                                </span>
                              )}
                              {(!bill.splits || Object.keys(bill.splits).length === 0 || Object.values(bill.splits).every(v => !parseFloat(v))) && (
                                <span className="text-[9px] bg-amber-950/80 text-amber-300 border border-amber-800/60 px-1.5 py-0.2 rounded font-sans font-semibold">
                                  Unassigned
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Monthly Amount - inline editable (writes to bill.amount) */}
                          <td className="p-3.5 text-right border-b border-r border-slate-800/80">
                            <InlineEdit
                              value={bill.amount}
                              type="currency"
                              onCommit={(/** @type {number} */ v) => updateBill(bill.id, { amount: v })}
                              className="font-mono text-slate-100 text-xs justify-end"
                            />
                          </td>

                          {/* Bi-weekly - derived, read-only */}
                          <td className="p-3.5 text-right font-mono text-blue-400 text-xs border-b border-r border-slate-800/80">
                            ${biWeeklyCost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>

                          {/* Person portions - derived */}
                          {accountPeople.map((/** @type {any} */ p) => {
                            const portion = getBillPersonMonthlyPortion(bill, p.id);
                            return (
                              <td key={p.id} className="p-3.5 text-right font-mono text-purple-300 text-xs border-b border-r border-slate-800/80">
                                ${portion.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </td>
                            );
                          })}

                          {/* Due Day - inline editable */}
                          <td className="p-3.5 text-center border-b border-r border-slate-800/80">
                            <div className="flex flex-col items-center gap-0.5">
                              <InlineEdit
                                value={bill.dueDay}
                                type="integer"
                                prefix="Day "
                                min={1}
                                max={31}
                                onCommit={(/** @type {number} */ v) => updateBill(bill.id, { dueDay: v })}
                                className="font-mono text-slate-400 text-xs justify-center"
                              />
                              {bill.period !== 'Monthly' && (
                                <span className="text-[10px] text-emerald-400 font-semibold px-1.5 py-0.2 rounded bg-emerald-950/60 border border-emerald-800/40">
                                  {formatBillDueMonths(bill)}
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Payment Notes - inline editable */}
                          <td className="p-3.5 text-left text-slate-300 text-xs border-b border-r border-slate-800/80">
                            <InlineEdit
                              value={bill.paymentNotes || bill.paymentSource || ''}
                              type="text"
                              onCommit={(/** @type {string} */ v) => updateBill(bill.id, { paymentNotes: v, paymentSource: v })}
                              className="text-slate-300 text-xs justify-start text-left pr-4"
                              displayFn={(/** @type {string} */ v) => v || '-'}
                            />
                          </td>

                          {/* Bank Match Names - inline editable */}
                          <td className="p-3.5 text-left text-slate-300 text-xs border-b border-r border-slate-800/80">
                            <InlineEdit
                              value={bill.bankMatchNames || bill.matchingKey || ''}
                              type="text"
                              onCommit={(/** @type {string} */ v) => updateBill(bill.id, { matchingKey: v, bankMatchNames: v })}
                              className="text-slate-300 text-xs justify-start text-left pr-4"
                              placeholder="e.g. GA POWER, COMCAST"
                              displayFn={(/** @type {string} */ v) => v ? <span className="px-1.5 py-0.5 rounded bg-blue-950/70 border border-blue-800/50 text-blue-300 font-mono text-[10px]">{v}</span> : <span className="text-slate-600 italic">-</span>}
                            />
                          </td>

                          {/* Notes */}
                          <td className="p-3.5 text-left text-slate-500 italic max-w-xs truncate text-xs border-b border-slate-800/80">
                            <InlineEdit
                              value={bill.notes || ''}
                              type="text"
                              onCommit={(/** @type {string} */ v) => updateBill(bill.id, { notes: v })}
                              className="text-slate-500 italic max-w-xs truncate text-xs justify-start text-left pr-4"
                              displayFn={(/** @type {string} */ v) => v || '-'}
                            />
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                <tfoot className="bg-slate-900 font-bold text-slate-200 sticky bottom-0 z-10 shadow-lg">
                  <tr>
                    <td className="p-3.5 text-left text-slate-400 border-t-2 border-slate-700 border-r border-r-slate-800/80">Account Subtotal</td>
                    <td className="p-3.5 text-right font-mono text-rose-400 border-t-2 border-slate-700 border-r border-r-slate-800/80">${accountTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    <td className="p-3.5 text-right font-mono text-blue-400 border-t-2 border-slate-700 border-r border-r-slate-800/80">${toPerPaycheckBudgetAmount(accountTotal, 'bi-weekly').toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                    {accountPeople.map((/** @type {any} */ p) => {
                      const pTotal = round2(accountBills.reduce((/** @type {number} */ s, /** @type {any} */ b) => round2(s + getBillPersonMonthlyPortion(b, p.id)), 0));
                      return (
                        <td key={p.id} className="p-3.5 text-right font-mono text-purple-300 border-t-2 border-slate-700 border-r border-r-slate-800/80">${pTotal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                      );
                    })}
                    <td colSpan={4} className="border-t-2 border-slate-700" />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        );
      })}

    </div>
  );
}
