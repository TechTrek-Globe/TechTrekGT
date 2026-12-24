import React, { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import {
  Receipt, Plus, ArrowRight, CheckCircle2, Trash2, Edit2,
  RefreshCw, CreditCard, Plane, Building, Train,
  Utensils, ShoppingBag, ShoppingCart, AlertCircle, ShieldCheck, Search, X, Scale
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useSettings } from '../../context/SettingsContext';
import { useExchangeRate } from '../../hooks/useExchangeRate';
import { getApiUrl, apiFetch } from '../../utils/api';
import { resilientFetch } from '../../utils/mutationQueue';
import {
  DEFAULT_CURRENCY,
  convertCurrency,
  formatCurrency,
  splitEqually,
  calculateSettleUp,
  computeFxVariance,
  getSplitSettledAmount,
  getExpenseTiming,
  getCleanExpenseTitle,
  exportLedgerCsv
} from '../../utils/expenseLedger';
import { PersonLedgerTab } from './PersonLedgerTab.jsx';
import { SettleUpTab } from './SettleUpTab.jsx';
import { LedgerInsightsStrip } from './LedgerInsightsStrip.jsx';
import { ShareSettleModal } from './ShareSettleModal.jsx';

const CATEGORY_MAP = {
  flight: { label: 'Flights', icon: Plane, badge: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  lodging: { label: 'Hotels', icon: Building, badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  hotel: { label: 'Hotels', icon: Building, badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  transit: { label: 'Rail/Trans', icon: Train, badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  train: { label: 'Rail/Trans', icon: Train, badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  rail: { label: 'Rail/Trans', icon: Train, badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  dining: { label: 'Dining', icon: Utensils, badge: 'bg-orange-500/15 text-orange-300 border-orange-500/30' },
  restaurant: { label: 'Dining', icon: Utensils, badge: 'bg-orange-500/15 text-orange-300 border-orange-500/30' },
  market: { label: 'Markets', icon: ShoppingBag, badge: 'bg-purple-500/15 text-purple-300 border-purple-500/30' },
  activity: { label: 'Activities', icon: ShoppingBag, badge: 'bg-violet-500/15 text-violet-300 border-violet-500/30' },
  excursion: { label: 'Activities', icon: ShoppingBag, badge: 'bg-violet-500/15 text-violet-300 border-violet-500/30' },
  tour: { label: 'Activities', icon: ShoppingBag, badge: 'bg-violet-500/15 text-violet-300 border-violet-500/30' },
  other: { label: 'Other', icon: Receipt, badge: 'bg-slate-500/15 text-slate-300 border-slate-500/30' }
};

const CATEGORIES = [
  { id: 'all', label: 'All Categories' },
  { id: 'flight', label: 'Flights' },
  { id: 'lodging', label: 'Hotels' },
  { id: 'transit', label: 'Rail/Trans' },
  { id: 'activity', label: 'Activities' },
  { id: 'dining', label: 'Dining' },
  { id: 'market', label: 'Markets' },
  { id: 'other', label: 'Other' }
];

function normalizeCategory(cat) {
  const c = (cat || 'other').toLowerCase();
  if (c === 'hotel') return 'lodging';
  if (c === 'train' || c === 'rail') return 'transit';
  if (c === 'restaurant') return 'dining';
  if (c === 'excursion' || c === 'tour') return 'activity';
  return c;
}

const CURRENCIES = ['PLN', 'USD', 'EUR', 'GBP'];

const SETTLE_METHOD_MAP = {
  cash: 'Cash',
  bank_transfer: 'Bank Transfer',
  zelle: 'Zelle',
  venmo: 'Venmo',
  apple_pay: 'Apple Pay',
  cash_app: 'Cash App',
  both_paid_separately: 'Both Paid Separately',
  paypal: 'PayPal',
  credit_card_split: 'Credit Card (Split at POS)',
  revolut_wise: 'Revolut / Wise',
  other: 'Other',
  apple_cash: 'Apple Pay',
  revolut: 'Revolut',
  blik: 'BLIK',
  transfer: 'Bank Transfer'
};

function readTabFromUrl() {
  if (typeof window === 'undefined') return 'overview';
  const raw = new URLSearchParams(window.location.search).get('tab');
  return raw || 'overview';
}

function writeTabToUrl(tabId) {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (tabId === 'overview') {
    url.searchParams.delete('tab');
  } else {
    url.searchParams.set('tab', tabId);
  }
  const relative = `${url.pathname}${url.search}${url.hash}`;
  // Preserve /wayfinder/ subpath strictly
  if (!relative.startsWith('/wayfinder')) return;
  window.history.replaceState({}, '', relative);
}

function dispatchAuthExpired(url, status = 401) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('wayfinder:auth-expired', {
      detail: { status, url }
    }));
  }
}

export function ExpenseLedger({ journeyId = 'poland-christmas-2026', agendaRole = null }) {
  const { user, setIsAuthModalOpen } = useAuth();
  const { settings, openSettings } = useSettings();
  const fxState = useExchangeRate();
  const plnPerUnit = fxState.plnPerUnit || {};

  const isViewer = agendaRole === 'viewer';
  const [expenses, setExpenses] = useState([]);
  const [settlements, setSettlements] = useState([]);
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Toast & inline confirmation modal (replaces native alert/confirm)
  const [toast, setToast] = useState(null); // { type: 'error'|'success', message }
  const [confirmState, setConfirmState] = useState(null); // { title, message, confirmLabel, onConfirm }

  const showToast = useCallback((message, type = 'error') => {
    setToast({ message, type });
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(t);
  }, [toast]);

  const displayCurrency = settings.currency || 'USD';
  const [activeTab, setActiveTab] = useState(readTabFromUrl);
  const [personItemFilter, setPersonItemFilter] = useState('all'); // 'all' | 'paid_by' | 'outstanding' | 'settled'
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [timingFilter, setTimingFilter] = useState('all'); // 'all' | 'prepaid' | 'on_trip'
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const searchInputRef = useRef(null);

  // Sync tab with popstate
  useEffect(() => {
    const onPopState = () => setActiveTab(readTabFromUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const handleSelectTab = useCallback((tabId) => {
    setActiveTab(tabId);
    setPersonItemFilter('all');
    writeTabToUrl(tabId);
  }, []);

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
      event.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Modal states
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState(null);
  const [isSettleModalOpen, setIsSettleModalOpen] = useState(false);
  const [activeTransferToSettle, setActiveTransferToSettle] = useState(null);
  const [activeItemToSettle, setActiveItemToSettle] = useState(null); // { expense, split, remaining }
  const [settleAmountInput, setSettleAmountInput] = useState('');
  const [settleMethod, setSettleMethod] = useState('venmo');
  const [shareTransfer, setShareTransfer] = useState(null);
  const [emailingUserId, setEmailingUserId] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Form state for new/edit expense
  const [formDesc, setFormDesc] = useState('');
  const [formTiming, setFormTiming] = useState('prepaid'); // 'prepaid' | 'on_trip'
  const [formCategory, setFormCategory] = useState('dining');
  const [formAmount, setFormAmount] = useState('');
  const [formCurrency, setFormCurrency] = useState(displayCurrency);
  const [formManualRate, setFormManualRate] = useState(''); // Optional override rate -> USD
  const [formPayer, setFormPayer] = useState('');
  const [formSplitType, setFormSplitType] = useState('equal');
  const [formSite, setFormSite] = useState('');
  const [formPaymentMethod, setFormPaymentMethod] = useState('');

  // Persistent Trip Payment Methods Store
  const [savedPaymentMethods, setSavedPaymentMethods] = useState(() => {
    try {
      const stored = localStorage.getItem(`wf_payment_methods_${journeyId}`);
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const saveTripPaymentMethod = useCallback((newMethod) => {
    const trimmed = (newMethod || '').trim();
    if (!trimmed) return;
    setSavedPaymentMethods((prev) => {
      if (prev.some((m) => m.toLowerCase() === trimmed.toLowerCase())) return prev;
      const updated = [...prev, trimmed];
      try {
        localStorage.setItem(`wf_payment_methods_${journeyId}`, JSON.stringify(updated));
      } catch {
        // Ignore quota errors
      }
      return updated;
    });
  }, [journeyId]);

  const removeTripPaymentMethod = useCallback((methodToRemove, e) => {
    if (e) e.stopPropagation();
    setSavedPaymentMethods((prev) => {
      const updated = prev.filter((m) => m.toLowerCase() !== methodToRemove.toLowerCase());
      try {
        localStorage.setItem(`wf_payment_methods_${journeyId}`, JSON.stringify(updated));
      } catch {
        // Ignore quota errors
      }
      return updated;
    });
    if (formPaymentMethod.toLowerCase() === methodToRemove.toLowerCase()) {
      setFormPaymentMethod('');
    }
  }, [journeyId, formPaymentMethod]);

  const availablePaymentMethods = useMemo(() => {
    const baseDefaults = ['Visa', 'Mastercard', 'Amex', 'Apple Pay', 'PayPal', 'Cash'];
    const fromExpenses = (expenses || []).map((e) => (e.payment_method || '').trim()).filter(Boolean);
    const merged = [];
    const seen = new Set();
    for (const m of [...savedPaymentMethods, ...fromExpenses, ...baseDefaults]) {
      const lower = m.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        merged.push(m);
      }
    }
    return merged;
  }, [expenses, savedPaymentMethods]);

  const [savedBookingSites, setSavedBookingSites] = useState(() => {
    try {
      const stored = localStorage.getItem(`wf_booking_sites_${journeyId}`);
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const saveTripBookingSite = useCallback((newSite) => {
    const trimmed = (newSite || '').trim();
    if (!trimmed) return;
    setSavedBookingSites((prev) => {
      if (prev.some((s) => s.toLowerCase() === trimmed.toLowerCase())) return prev;
      const updated = [...prev, trimmed];
      try {
        localStorage.setItem(`wf_booking_sites_${journeyId}`, JSON.stringify(updated));
      } catch {
        // Ignore quota errors
      }
      return updated;
    });
  }, [journeyId]);

  const availableBookingSites = useMemo(() => {
    const baseDefaults = ['Booking.com', 'Hotels.com', 'PKP Intercity', 'GetYourGuide', 'Airlines', 'On-Site'];
    const fromExpenses = (expenses || []).map((e) => (e.purchase_site || '').trim()).filter(Boolean);
    const merged = [];
    const seen = new Set();
    for (const s of [...savedBookingSites, ...fromExpenses, ...baseDefaults]) {
      const lower = s.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        merged.push(s);
      }
    }
    return merged;
  }, [expenses, savedBookingSites]);

  const currentUserId = user?.id || user?.userId || 'self';
  const currentUserName = user?.name || user?.email?.split('@')[0] || 'Traveler';

  const participants = useMemo(() => {
    const list = [];
    const seen = new Set();
    for (const m of members) {
      if (!m?.id || seen.has(m.id)) continue;
      seen.add(m.id);
      list.push({ id: m.id, name: m.name || m.email || 'Collaborator', role: m.role || null });
    }
    if (!seen.has(currentUserId)) {
      list.unshift({ id: currentUserId, name: currentUserName, role: agendaRole || null });
    }
    return list;
  }, [members, currentUserId, currentUserName, agendaRole]);

  // Load expenses and agenda members from D1
  const loadExpenses = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const encodedId = encodeURIComponent(journeyId);
      const [res, membersRes] = await Promise.all([
        apiFetch(`/api/wayfinder/expenses?journey_id=${encodedId}`),
        apiFetch(`/api/wayfinder/agendas/${encodedId}/members`).catch(() => null),
      ]);
      if (membersRes?.ok) {
        const memData = await membersRes.json().catch(() => ({}));
        setMembers(Array.isArray(memData.members) ? memData.members : []);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setExpenses(data.expenses || []);
      setSettlements(data.settlements || []);
    } catch (e) {
      console.warn('[ExpenseLedger] failed to fetch from backend:', e.message);
      setError('Unable to fetch remote expenses. Check your connection and retry.');
    } finally {
      setLoading(false);
    }
  }, [journeyId]);

  useEffect(() => {
    loadExpenses();
  }, [loadExpenses]);

  useEffect(() => {
    const handleSyncComplete = (e) => {
      if (e.detail?.syncedCount > 0) {
        loadExpenses();
      }
    };
    const handleExpensesUpdated = () => {
      loadExpenses();
    };
    window.addEventListener('wayfinder:sync-complete', handleSyncComplete);
    window.addEventListener('wayfinder:expenses-updated', handleExpensesUpdated);
    return () => {
      window.removeEventListener('wayfinder:sync-complete', handleSyncComplete);
      window.removeEventListener('wayfinder:expenses-updated', handleExpensesUpdated);
    };
  }, [loadExpenses]);

  // Live FX-reactive settle-up calculations (full precision inside calculateSettleUp)
  const { balances, transfers, directTransfers, totalExpeditionInDisplay } = useMemo(() => {
    return calculateSettleUp(expenses, settlements, displayCurrency, plnPerUnit);
  }, [expenses, settlements, displayCurrency, plnPerUnit]);

  const userBalance = useMemo(() => {
    return balances.find((b) => b.id === currentUserId) || { paid: 0, owed: 0, net: 0, settlementsPaid: 0 };
  }, [balances, currentUserId]);

  // Resolve active person tab safely
  const activePersonId = activeTab.startsWith('person:') ? activeTab.slice('person:'.length) : null;
  const activePerson = activePersonId ? participants.find((p) => p.id === activePersonId) : null;

  // Guard unknown ?tab=person:<id> deep links
  useEffect(() => {
    if (activePersonId && !loading && participants.length > 0 && !activePerson) {
      handleSelectTab('overview');
    }
  }, [activePersonId, loading, participants.length, activePerson, handleSelectTab]);

  // Overview filtered expenses
  const overviewFilteredExpenses = useMemo(() => {
    let result = selectedCategory === 'all'
      ? expenses
      : expenses.filter((e) => normalizeCategory(e.category) === selectedCategory);
    if (timingFilter !== 'all') {
      result = result.filter((e) => getExpenseTiming(e) === timingFilter);
    }
    const q = deferredSearchQuery.trim().toLowerCase();
    if (q) {
      result = result.filter((e) =>
        [
          e.description,
          e.purchase_site,
          e.payment_method,
          e.paid_by_name,
          e.currency_original,
          e.created_at,
          e.expense_date,
        ]
          .filter(Boolean)
          .some((val) => String(val).toLowerCase().includes(q))
      );
    }
    return result;
  }, [expenses, selectedCategory, timingFilter, deferredSearchQuery]);

  // Person-tab scoped filtered expenses
  const personFilteredExpenses = useMemo(() => {
    if (!activePersonId) return [];
    const involvesPerson = (exp) =>
      (exp.paid_by_user_id || exp.user_id) === activePersonId ||
      (exp.splits || []).some((s) => s.user_id === activePersonId);

    const base = expenses.filter(involvesPerson);
    if (personItemFilter === 'paid_by') {
      return base.filter((e) => (e.paid_by_user_id || e.user_id) === activePersonId);
    }
    if (personItemFilter === 'outstanding') {
      return base.filter((e) => {
        const payerId = e.paid_by_user_id || e.user_id;
        return (e.splits || []).some((s) => {
          const isDebtor = s.user_id === activePersonId && payerId !== activePersonId;
          const isCreditor = payerId === activePersonId && s.user_id !== activePersonId;
          return (isDebtor || isCreditor) && !s.is_settled;
        });
      });
    }
    if (personItemFilter === 'settled') {
      return base.filter((e) => {
        const relevant = (e.splits || []).filter((s) => s.user_id === activePersonId || (e.paid_by_user_id || e.user_id) === activePersonId);
        return relevant.length > 0 && relevant.every((s) => Boolean(s.is_settled) || s.user_id === (e.paid_by_user_id || e.user_id)) &&
          relevant.some((s) => Boolean(s.is_settled));
      });
    }
    return base;
  }, [expenses, activePersonId, personItemFilter]);

  // Modal open handlers
  const handleOpenAddModal = useCallback((preselectedPayerId = null) => {
    setEditingExpense(null);
    setFormDesc('');
    setFormTiming('prepaid');
    setFormCategory('dining');
    setFormAmount('');
    setFormCurrency(displayCurrency);
    setFormManualRate('');
    setFormPayer(preselectedPayerId || currentUserId);
    setFormSplitType('equal');
    setFormSite('');
    setFormPaymentMethod('');
    setIsAddModalOpen(true);
  }, [displayCurrency, currentUserId]);

  const handleOpenEditModal = useCallback((exp) => {
    setEditingExpense(exp);
    setFormTiming(getExpenseTiming(exp));
    setFormDesc(getCleanExpenseTitle(exp.description || ''));
    setFormCategory(normalizeCategory(exp.category || 'dining'));
    setFormAmount(String(exp.amount_original || ''));
    setFormCurrency(exp.currency_original || displayCurrency);
    setFormManualRate(
      exp.currency_original && exp.currency_original !== 'USD' && exp.exchange_rate
        ? String(exp.exchange_rate)
        : ''
    );
    setFormSite(exp.purchase_site || '');
    setFormPaymentMethod(exp.payment_method || '');
    setFormPayer(exp.paid_by_user_id || exp.user_id || currentUserId);
    if (exp.splits && exp.splits.length === 1 && exp.splits[0].percentage === 100) {
      setFormSplitType('self');
    } else {
      setFormSplitType('equal');
    }
    setIsAddModalOpen(true);
  }, [displayCurrency, currentUserId]);

  const handleSaveExpense = async (e) => {
    e.preventDefault();
    if (!formDesc.trim() || !formAmount || Number(formAmount) <= 0) return;

    setIsSubmitting(true);
    try {
      const amt = Number(formAmount);
      const selectedPayerId = formPayer || currentUserId;
      const payerObj = participants.find((p) => p.id === selectedPayerId) || {
        id: selectedPayerId,
        name: selectedPayerId === currentUserId
          ? currentUserName
          : (editingExpense?.paid_by_name || 'Collaborator'),
      };

      const splits = formSplitType === 'equal'
        ? splitEqually(amt, participants)
        : [{ userId: payerObj.id, userName: payerObj.name, amountOwed: amt, percentage: 100 }];

      const cleanDescInput = getCleanExpenseTitle(formDesc);
      const finalDescription = formTiming === 'on_trip'
        ? `Trip Expense - ${cleanDescInput}`
        : cleanDescInput;

      const manualRateNum = Number(formManualRate);
      const payload = {
        journey_id: journeyId,
        description: finalDescription,
        category: formCategory,
        amount_original: amt,
        currency_original: formCurrency,
        paid_by_name: payerObj.name,
        paid_by_user_id: payerObj.id,
        purchase_site: formSite.trim() || null,
        payment_method: formPaymentMethod.trim() || null,
        ...(formCurrency !== 'USD' && Number.isFinite(manualRateNum) && manualRateNum > 0
          ? { exchange_rate: manualRateNum, exchange_rate_source: 'manual' }
          : {}),
        splits: splits.map((s) => ({
          user_id: s.userId,
          user_name: s.userName,
          amount_owed: s.amountOwed,
          percentage: s.percentage
        }))
      };

      const url = editingExpense
        ? getApiUrl(`/api/wayfinder/expenses/${editingExpense.id}`)
        : getApiUrl('/api/wayfinder/expenses');

      const res = await resilientFetch(url, {
        method: editingExpense ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload)
      }, {
        entityType: 'expense',
        entityId: editingExpense?.id,
        action: `${editingExpense ? 'Edit' : 'Add'} expense: ${formDesc.trim()}`
      });

      if (!res.ok) {
        if (res.status === 401) {
          dispatchAuthExpired(url, 401);
          setIsAuthModalOpen(true);
          throw new Error('Session expired. Please sign in again.');
        }
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Server error (${res.status})`);
      }

      if (formPaymentMethod.trim()) saveTripPaymentMethod(formPaymentMethod.trim());
      if (formSite.trim()) saveTripBookingSite(formSite.trim());

      setIsAddModalOpen(false);
      setEditingExpense(null);
      setFormDesc('');
      setFormAmount('');
      setFormManualRate('');
      showToast(editingExpense ? 'Expense updated.' : 'Expense saved.', 'success');
      await loadExpenses();
    } catch (err) {
      showToast(`Error saving expense: ${err.message}`, 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const openTransferSettleModal = useCallback((tx) => {
    setActiveTransferToSettle(tx);
    setSettleAmountInput(Number(tx.amount || 0).toFixed(2));
    setIsSettleModalOpen(true);
  }, []);

  const openItemSettleModal = useCallback((expense, split) => {
    const info = getSplitSettledAmount(split, settlements);
    setActiveItemToSettle({ expense, split, remaining: info.remaining, settledSoFar: info.settled });
    setSettleAmountInput(info.remaining.toFixed(2));
  }, [settlements]);

  // Handle Full or Partial Total Settle-Up Submit
  const handleSettleUp = async () => {
    if (!activeTransferToSettle) return;
    const payAmt = Number(settleAmountInput);
    if (!Number.isFinite(payAmt) || payAmt <= 0 || payAmt > Number(activeTransferToSettle.amount) + 0.001) {
      showToast('Enter a positive amount up to the remaining balance.', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const url = getApiUrl('/api/wayfinder/expenses/settle');
      const isPartial = payAmt < Number(activeTransferToSettle.amount) - 0.009;
      const res = await resilientFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          journey_id: journeyId,
          from_user_id: activeTransferToSettle.fromUserId,
          from_user_name: activeTransferToSettle.fromUserName,
          to_user_id: activeTransferToSettle.toUserId,
          to_user_name: activeTransferToSettle.toUserName,
          amount: Math.round(payAmt * 100) / 100,
          currency: activeTransferToSettle.currency,
          method: settleMethod,
          notes: `${isPartial ? 'Partial payment' : 'Settled'} via ${SETTLE_METHOD_MAP[settleMethod] || settleMethod}`
        })
      }, {
        entityType: 'settlement',
        action: `Settle ${formatCurrency(payAmt, activeTransferToSettle.currency)} from ${activeTransferToSettle.fromUserName} to ${activeTransferToSettle.toUserName}`
      });

      if (!res.ok) {
        if (res.status === 401) {
          dispatchAuthExpired(url, 401);
          setIsAuthModalOpen(true);
          throw new Error('Session expired. Please sign in again.');
        }
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Server error (${res.status})`);
      }

      setIsSettleModalOpen(false);
      setActiveTransferToSettle(null);
      showToast(isPartial ? 'Partial payment recorded.' : 'Settlement recorded.', 'success');
      await loadExpenses();
    } catch (e) {
      showToast(`Settlement error: ${e.message}`, 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Handle Full or Partial Item-by-Item Settle Submit
  const handleConfirmItemSettle = async () => {
    if (!activeItemToSettle) return;
    const { expense, split, remaining } = activeItemToSettle;
    const payAmt = Number(settleAmountInput);
    if (!Number.isFinite(payAmt) || payAmt <= 0 || payAmt > remaining + 0.001) {
      showToast(`Enter an amount between 0.01 and ${remaining.toFixed(2)}.`, 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const fromUserId = split.user_id;
      const fromUserName = split.user_name || 'Member';
      const toUserId = expense.paid_by_user_id || expense.user_id;
      const toUserName = expense.paid_by_name || 'Member';
      const cur = expense.currency_original || DEFAULT_CURRENCY;
      const isPartial = payAmt < remaining - 0.009;
      const url = getApiUrl('/api/wayfinder/expenses/settle');

      const res = await resilientFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          journey_id: journeyId,
          from_user_id: fromUserId,
          from_user_name: fromUserName,
          to_user_id: toUserId,
          to_user_name: toUserName,
          amount: Math.round(payAmt * 100) / 100,
          currency: cur,
          method: settleMethod,
          notes: `${isPartial ? 'Partial' : 'Settled'} ${expense.description}`,
          expense_id: expense.id,
          split_id: split.id
        })
      }, {
        entityType: 'settlement',
        action: `Settle item: ${expense.description} (${fromUserName})`
      });

      if (!res.ok) {
        if (res.status === 401) {
          dispatchAuthExpired(url, 401);
          setIsAuthModalOpen(true);
          throw new Error('Session expired. Please sign in again.');
        }
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Server error (${res.status})`);
      }

      setActiveItemToSettle(null);
      showToast(isPartial ? 'Partial item payment recorded.' : 'Item settled.', 'success');
      await loadExpenses();
    } catch (e) {
      showToast(`Error settling item: ${e.message}`, 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUndoSplit = (splitId, desc = 'item') => {
    setConfirmState({
      title: 'Undo Settlement',
      message: `Undo settlement payment(s) for "${desc}" and mark the balance as owed again?`,
      confirmLabel: 'Undo Settlement',
      onConfirm: async () => {
        setIsSubmitting(true);
        try {
          const url = getApiUrl(`/api/wayfinder/expenses/settle?split_id=${encodeURIComponent(splitId)}`);
          const res = await resilientFetch(url, { method: 'DELETE', credentials: 'include' }, {
            entityType: 'settlement',
            action: `Undo settlement for ${desc}`
          });
          if (!res.ok) {
            if (res.status === 401) {
              dispatchAuthExpired(url, 401);
              setIsAuthModalOpen(true);
              throw new Error('Session expired. Please sign in again.');
            }
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `Server error (${res.status})`);
          }
          showToast('Settlement undone.', 'success');
          await loadExpenses();
        } catch (e) {
          showToast(`Error undoing settlement: ${e.message}`, 'error');
        } finally {
          setIsSubmitting(false);
          setConfirmState(null);
        }
      }
    });
  };

  const handleUndoSettlement = (settlementId) => {
    setConfirmState({
      title: 'Delete Settlement Payment',
      message: 'Undo and remove this recorded settlement payment from the ledger?',
      confirmLabel: 'Delete Payment',
      onConfirm: async () => {
        setIsSubmitting(true);
        try {
          const url = getApiUrl(`/api/wayfinder/expenses/settle?settlement_id=${encodeURIComponent(settlementId)}`);
          const res = await resilientFetch(url, { method: 'DELETE', credentials: 'include' }, {
            entityType: 'settlement',
            action: 'Delete settlement record'
          });
          if (!res.ok) {
            if (res.status === 401) {
              dispatchAuthExpired(url, 401);
              setIsAuthModalOpen(true);
              throw new Error('Session expired. Please sign in again.');
            }
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `Server error (${res.status})`);
          }
          showToast('Settlement removed.', 'success');
          await loadExpenses();
        } catch (e) {
          showToast(`Error undoing settlement: ${e.message}`, 'error');
        } finally {
          setIsSubmitting(false);
          setConfirmState(null);
        }
      }
    });
  };

  const handleDeleteExpense = (exp) => {
    setConfirmState({
      title: 'Delete Expense',
      message: `Delete "${exp.description}" and any linked splits or settlement records?`,
      confirmLabel: 'Delete Expense',
      onConfirm: async () => {
        setIsSubmitting(true);
        try {
          const url = getApiUrl(`/api/wayfinder/expenses/${encodeURIComponent(exp.id)}`);
          const res = await resilientFetch(url, { method: 'DELETE', credentials: 'include' }, {
            entityType: 'expense',
            entityId: exp.id,
            action: 'Delete expense'
          });
          if (!res.ok) {
            if (res.status === 401) {
              dispatchAuthExpired(url, 401);
              setIsAuthModalOpen(true);
              throw new Error('Session expired. Please sign in again.');
            }
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `Server error (${res.status})`);
          }
          showToast('Expense deleted.', 'success');
          await loadExpenses();
        } catch (e) {
          showToast(`Failed to delete expense: ${e.message}`, 'error');
        } finally {
          setIsSubmitting(false);
          setConfirmState(null);
        }
      }
    });
  };

  const handleExportCsv = useCallback(() => {
    exportLedgerCsv(expenses, displayCurrency, plnPerUnit, `${journeyId}-expenses.csv`);
    showToast('CSV exported.', 'success');
  }, [expenses, displayCurrency, plnPerUnit, journeyId, showToast]);

  const handlePrint = useCallback(() => {
    if (typeof window !== 'undefined') window.print();
  }, []);

  const handleEmailSummary = useCallback((person) => {
    if (!person?.id) return;
    const targetName = person.name || 'this traveler';
    setConfirmState({
      title: `Email Settle-Up Summary`,
      message: `Send the full colored expense summary (KPI totals, Prepaid vs On-Trip split, Category Share bars, and itemized expenses) to ${targetName}?`,
      confirmLabel: 'Send Email',
      onConfirm: async () => {
        setEmailingUserId(person.id);
        setConfirmState(null);
        try {
          const res = await apiFetch(`/api/wayfinder/expenses/email-summary?journey_id=${encodeURIComponent(journeyId)}`, {
            method: 'POST',
            body: JSON.stringify({
              recipient_user_id: person.id,
              display_currency: displayCurrency,
              trip_days: 10
            })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (res.status === 401) setIsAuthModalOpen(true);
            throw new Error(data.error || `Server error (${res.status})`);
          }
          showToast(`Summary emailed to ${data.recipient_name || targetName}!`, 'success');
        } catch (err) {
          showToast(`Failed to send email: ${err.message}`, 'error');
        } finally {
          setEmailingUserId(null);
        }
      }
    });
  }, [journeyId, displayCurrency, setIsAuthModalOpen, showToast]);

  const renderExpenseCard = (exp) => {
    const catKey = normalizeCategory(exp.category);
    const catMeta = CATEGORY_MAP[catKey] || CATEGORY_MAP.other;
    const Icon = catMeta.icon || Receipt;
    const cur = exp.currency_original || DEFAULT_CURRENCY;
    const amt = Number(exp.amount_original || 0);
    const mySplit = exp.splits?.find((s) => s.user_id === currentUserId);
    const iPaid = (exp.paid_by_user_id || exp.user_id) === currentUserId;
    const fxVar = computeFxVariance(exp, plnPerUnit);
    const isOnTrip = getExpenseTiming(exp) === 'on_trip';
    const displayTitle = getCleanExpenseTitle(exp.description);

    return (
      <div
        key={exp.id}
        className="p-4 rounded-2xl glass-panel border border-white/10 hover:border-amber-500/30 bg-slate-900/80 transition-all shadow-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 group break-inside-avoid"
      >
        <div className="flex items-start sm:items-center space-x-3 min-w-0">
          <div className={`p-2.5 rounded-xl border ${catMeta.badge} shrink-0 mt-0.5 sm:mt-0`}>
            <Icon className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="font-bold text-white text-sm sm:text-base leading-tight group-hover:text-amber-200 transition-colors">
                {displayTitle}
              </h4>
              <span
                className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold tracking-wide shrink-0 ${
                  isOnTrip
                    ? 'bg-teal-500/15 border-teal-500/35 text-teal-300'
                    : 'bg-indigo-500/15 border-indigo-500/35 text-indigo-300'
                }`}
              >
                {isOnTrip ? 'On-Trip' : 'Prepaid'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-slate-400">
              <span>
                Paid by{' '}
                <strong className={iPaid ? 'text-emerald-300' : 'text-slate-200'}>
                  {iPaid ? `${exp.paid_by_name || currentUserName} (You)` : (exp.paid_by_name || 'Member')}
                </strong>
              </span>
              {exp.created_at && (
                <span className="font-mono text-[11px] text-slate-400">{String(exp.created_at).slice(0, 10)}</span>
              )}
              {mySplit && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-purple-500/15 border border-purple-500/30 text-purple-200 text-[11px] font-semibold">
                  Your share: {formatCurrency(mySplit.amount_owed, cur)}
                </span>
              )}
              {exp.purchase_site && (
                <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-sky-500/10 border border-sky-500/20 text-sky-300 text-[11px] font-medium">
                  <ShoppingCart className="w-3 h-3 text-sky-400" />
                  <span>{exp.purchase_site}</span>
                </span>
              )}
              {exp.payment_method && (
                <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-500/20 text-amber-300 text-[11px] font-medium">
                  <CreditCard className="w-3 h-3 text-amber-400" />
                  <span>{exp.payment_method}</span>
                </span>
              )}
              {fxVar && Math.abs(fxVar.deltaPct) >= 0.5 && (
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[10px] font-mono font-bold ${
                    fxVar.deltaPct > 0
                      ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  }`}
                  title={`Locked ${fxVar.lockedRate} (${fxVar.rateSource}${fxVar.rateDate ? ` ${fxVar.rateDate}` : ''}) vs live ${fxVar.liveRate} USD`}
                >
                  FX {fxVar.deltaPct > 0 ? `+${fxVar.deltaPct}%` : `${fxVar.deltaPct}%`} vs NBP
                </span>
              )}
            </div>

            {/* Split chips with partial & full settlement support */}
            {exp.splits && exp.splits.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                {exp.splits.map((s) => {
                  const isPayer = s.user_id === (exp.paid_by_user_id || exp.user_id);
                  const isCurrentUserSplit = s.user_id === currentUserId;
                  const firstName = s.user_name?.split(' ')[0] || 'Member';
                  const splitStatus = getSplitSettledAmount(s, settlements);

                  if (isPayer) {
                    return (
                      <span
                        key={s.id || s.user_id}
                        className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-[11px] text-slate-300"
                      >
                        <span>{firstName}: {formatCurrency(s.amount_owed, cur)}</span>
                        <span className="text-slate-400">(Paid)</span>
                      </span>
                    );
                  }

                  if (splitStatus.isFull) {
                    return (
                      <div
                        key={s.id || s.user_id}
                        className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-[11px] text-emerald-300"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        <span className="font-bold">
                          {firstName}: {formatCurrency(s.amount_owed, cur)}
                        </span>
                        <span className="text-emerald-300 font-medium">
                          Settled {s.settle_method ? `via ${SETTLE_METHOD_MAP[s.settle_method] || s.settle_method}` : ''}
                        </span>
                        {!isViewer && (
                          <button
                            type="button"
                            onClick={() => handleUndoSplit(s.id, exp.description)}
                            className="ml-1 text-slate-300 hover:text-red-300 underline text-[10px] cursor-pointer print:hidden"
                          >
                            Undo
                          </button>
                        )}
                      </div>
                    );
                  }

                  return (
                    <div
                      key={s.id || s.user_id}
                      className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px]"
                    >
                      <span className="text-amber-300 font-bold">
                        {isCurrentUserSplit
                          ? `You owe ${exp.paid_by_name?.split(' ')[0] || 'Payer'}: ${formatCurrency(splitStatus.remaining, cur)}`
                          : `${firstName} owes ${formatCurrency(splitStatus.remaining, cur)}`
                        }
                      </span>
                      {splitStatus.isPartial && (
                        <span className="text-[10px] text-emerald-300 font-mono">
                          ({formatCurrency(splitStatus.settled, cur)} paid)
                        </span>
                      )}
                      {!isViewer && (
                        <button
                          type="button"
                          onClick={() => openItemSettleModal(exp, s)}
                          className="px-2 py-0.5 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-[10px] transition-all cursor-pointer shadow-sm print:hidden"
                        >
                          {splitStatus.isPartial ? 'Settle Rest' : 'Settle'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Dual-currency pills & edit/delete */}
        <div className="flex items-center space-x-3 shrink-0 self-end sm:self-center">
          <div className="text-right space-y-0.5">
            <div className="font-mono font-black text-sm sm:text-base text-white">
              {formatCurrency(amt, cur)}
            </div>
            {cur !== displayCurrency && (
              <div className="inline-block px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-[11px] text-slate-300 font-mono">
                ≈ {formatCurrency(convertCurrency(amt, cur, displayCurrency, plnPerUnit), displayCurrency)}
              </div>
            )}
          </div>

          {!isViewer && (
            <div className="flex items-center space-x-1 print:hidden">
              <button
                type="button"
                onClick={() => handleOpenEditModal(exp)}
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-amber-400 hover:bg-amber-500/10 transition-colors cursor-pointer"
                title="Edit expense"
                aria-label="Edit expense"
              >
                <Edit2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => handleDeleteExpense(exp)}
                className="p-2 min-h-[44px] min-w-[44px] flex items-center justify-center rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
                title="Delete expense"
                aria-label="Delete expense"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5 animate-fade-in">
      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-20 sm:bottom-6 right-4 z-[120] max-w-sm px-4 py-3 rounded-2xl border shadow-2xl text-xs font-bold flex items-center space-x-2 animate-fade-in ${
            toast.type === 'success'
              ? 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
              : 'bg-rose-950/95 border-rose-500/40 text-rose-200'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="ml-1 text-slate-300 hover:text-white cursor-pointer"
            aria-label="Dismiss message"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {isViewer && (
        <div className="p-3.5 rounded-2xl bg-sky-500/10 border border-sky-500/25 text-sky-300 text-xs flex items-center space-x-2.5 shadow-sm">
          <ShieldCheck className="w-4 h-4 shrink-0 text-sky-400" />
          <span>Viewing shared expedition ledger with live currency conversion (read-only collaborator access).</span>
        </div>
      )}

      {/* Error Banner with Retry */}
      {error && (
        <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadExpenses}
            className="px-3 py-1.5 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-100 font-bold text-xs flex items-center space-x-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Top Controls & NBP FX Pill */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl glass-panel border border-amber-500/20 bg-slate-900/80">
        <div>
          <h2 className="text-xl sm:text-2xl font-black text-white flex items-center space-x-2.5">
            <Receipt className="w-6 h-6 text-amber-400" />
            <span>Shared Expense Ledger</span>
          </h2>
          <div className="flex flex-wrap items-center gap-2 mt-1">
            <span className="text-xs text-slate-300">
              Multi-currency splits &amp; settle-up tracker
            </span>
            <span
              className={`px-2 py-0.5 rounded-full border text-[10px] font-mono font-bold ${
                fxState.isOfflineFallback
                  ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                  : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              }`}
              title={`Rate source: ${fxState.source || 'nbp'}`}
            >
              1 USD = {fxState.usdToPln?.toFixed(2)} zł ({fxState.isOfflineFallback ? 'fallback' : (fxState.lastUpdated || 'NBP')})
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <button
            type="button"
            onClick={openSettings}
            className="flex items-center space-x-1.5 px-3 py-2 min-h-[40px] rounded-xl bg-slate-950 border border-amber-500/30 hover:border-amber-400 text-xs text-amber-300 font-bold transition-all cursor-pointer shadow-sm"
            title="Change base display currency in Settings"
          >
            <span className="text-slate-400 font-medium">Display:</span>
            <span className="font-mono text-white">{displayCurrency}</span>
          </button>

          {!isViewer && (
            <button
              type="button"
              onClick={() => handleOpenAddModal(activePersonId || currentUserId)}
              className="px-3.5 py-2 min-h-[40px] rounded-xl bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-slate-950 font-bold text-xs flex items-center space-x-1.5 transition-all shadow-md cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Add Expense</span>
            </button>
          )}
        </div>
      </div>

      {/* Horizontal Scrollable Per-Person Tab Bar */}
      <nav
        aria-label="Expense ledger views"
        className="flex items-center gap-1.5 overflow-x-auto scrollbar-none pb-1 print:hidden"
      >
        <button
          type="button"
          onClick={() => handleSelectTab('overview')}
          className={`px-3.5 py-2 min-h-[44px] rounded-xl text-xs font-bold whitespace-nowrap flex items-center space-x-2 border transition-all cursor-pointer shrink-0 ${
            activeTab === 'overview'
              ? 'bg-amber-500 text-slate-950 border-amber-400 shadow-md'
              : 'bg-slate-900/80 text-slate-300 border-white/10 hover:text-white hover:bg-white/5'
          }`}
        >
          <Receipt className="w-4 h-4" />
          <span>All Expenses</span>
          <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
            activeTab === 'overview' ? 'bg-slate-950/20 text-slate-950' : 'bg-white/10 text-slate-300'
          }`}>
            {expenses.length}
          </span>
        </button>

        {participants.map((p) => {
          const tabId = `person:${p.id}`;
          const isActive = activeTab === tabId;
          const bal = balances.find((b) => b.id === p.id);
          const net = bal?.net || 0;
          const firstName = (p.name || 'Member').split(' ')[0];
          const initials = (p.name || 'M').split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();

          return (
            <button
              key={p.id}
              type="button"
              onClick={() => handleSelectTab(tabId)}
              className={`px-3 py-2 min-h-[44px] rounded-xl text-xs font-bold whitespace-nowrap flex items-center space-x-2 border transition-all cursor-pointer shrink-0 ${
                isActive
                  ? 'bg-sky-500 text-slate-950 border-sky-400 shadow-md'
                  : 'bg-slate-900/80 text-slate-300 border-white/10 hover:text-white hover:bg-white/5'
              }`}
            >
              <span className={`w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-black ${
                isActive ? 'bg-slate-950/20 text-slate-950' : 'bg-white/10 text-slate-200'
              }`}>
                {initials}
              </span>
              <span>{firstName}</span>
              <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                isActive
                  ? 'bg-slate-950/20 text-slate-950'
                  : net > 0.01
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : net < -0.01
                      ? 'bg-amber-500/15 text-amber-300'
                      : 'bg-white/10 text-slate-300'
              }`}>
                {Math.abs(net) <= 0.01
                  ? 'Settled'
                  : `${net > 0 ? '+' : ''}${formatCurrency(net, displayCurrency)}`}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => handleSelectTab('settle')}
          className={`px-3.5 py-2 min-h-[44px] rounded-xl text-xs font-bold whitespace-nowrap flex items-center space-x-2 border transition-all cursor-pointer shrink-0 ${
            activeTab === 'settle'
              ? 'bg-emerald-500 text-slate-950 border-emerald-400 shadow-md'
              : 'bg-slate-900/80 text-slate-300 border-white/10 hover:text-white hover:bg-white/5'
          }`}
        >
          <Scale className="w-4 h-4" />
          <span>Settle Up</span>
          {transfers.length > 0 && (
            <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
              activeTab === 'settle' ? 'bg-slate-950/20 text-slate-950' : 'bg-amber-500/20 text-amber-300'
            }`}>
              {transfers.length}
            </span>
          )}
        </button>
      </nav>

      {/* Active Tab Content */}
      {loading ? (
        <div className="text-center py-12 text-slate-400 text-sm">Loading expense ledger...</div>
      ) : activeTab === 'settle' ? (
        <SettleUpTab
          transfers={transfers}
          directTransfers={directTransfers}
          settlements={settlements}
          settleMethodMap={SETTLE_METHOD_MAP}
          isViewer={isViewer}
          onSettleTransfer={openTransferSettleModal}
          onShareTransfer={setShareTransfer}
          onEmailPerson={handleEmailSummary}
          emailingUserId={emailingUserId}
          onUndoSettlement={handleUndoSettlement}
        />
      ) : activePerson ? (
        <PersonLedgerTab
          person={activePerson}
          balance={balances.find((b) => b.id === activePerson.id)}
          transfers={transfers}
          expenses={expenses}
          displayCurrency={displayCurrency}
          plnPerUnit={plnPerUnit}
          currentUserId={currentUserId}
          isViewer={isViewer}
          totalExpeditionInDisplay={totalExpeditionInDisplay}
          itemFilter={personItemFilter}
          onItemFilterChange={setPersonItemFilter}
          onAddExpenseForPerson={(pid) => handleOpenAddModal(pid)}
          onSettleTransfer={openTransferSettleModal}
          onShareTransfer={setShareTransfer}
          onEmailPerson={handleEmailSummary}
          isEmailing={emailingUserId === activePerson.id}
          onOpenSettleTab={() => handleSelectTab('settle')}
        >
          {personFilteredExpenses.length === 0 ? (
            <div className="p-8 text-center rounded-2xl bg-slate-900/50 border border-white/10 text-xs text-slate-400">
              No matching expenses for {(activePerson.name || 'this traveler').split(' ')[0]}.
            </div>
          ) : (
            <div className="space-y-3">
              {personFilteredExpenses.map(renderExpenseCard)}
            </div>
          )}
        </PersonLedgerTab>
      ) : (
        <div className="space-y-5">
          {/* Overview KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <div className="p-4 rounded-2xl glass-panel border border-white/10 bg-slate-900/60 space-y-1">
              <span className="text-[11px] font-bold text-slate-400 uppercase tracking-wider">Total Trip Spend</span>
              <div className="text-xl sm:text-2xl font-black font-mono text-white">
                {formatCurrency(totalExpeditionInDisplay, displayCurrency)}
              </div>
              <span className="text-[11px] text-slate-400">{expenses.length} recorded entries</span>
            </div>

            <div className="p-4 rounded-2xl glass-panel border border-sky-500/20 bg-sky-950/20 space-y-1">
              <span className="text-[11px] font-bold text-sky-400 uppercase tracking-wider">You Paid</span>
              <div className="text-xl sm:text-2xl font-black font-mono text-white">
                {formatCurrency(userBalance.paid, displayCurrency)}
              </div>
              <span className="text-[11px] text-slate-400">{currentUserName.split(' ')[0]} out-of-pocket</span>
            </div>

            <div className="p-4 rounded-2xl glass-panel border border-purple-500/20 bg-purple-950/20 space-y-1">
              <span className="text-[11px] font-bold text-purple-400 uppercase tracking-wider">Your Share</span>
              <div className="text-xl sm:text-2xl font-black font-mono text-white">
                {formatCurrency(userBalance.owed, displayCurrency)}
              </div>
              <span className="text-[11px] text-slate-400">Allocated split share</span>
            </div>

            <div className={`p-4 rounded-2xl glass-panel border space-y-1 ${
              userBalance.net > 0.01
                ? 'border-emerald-500/30 bg-emerald-950/25'
                : userBalance.net < -0.01
                  ? 'border-amber-500/30 bg-amber-950/25'
                  : 'border-white/10 bg-slate-900/60'
            }`}>
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Your Net Balance</span>
              <div className={`text-xl sm:text-2xl font-black font-mono ${
                userBalance.net > 0.01 ? 'text-emerald-400' : userBalance.net < -0.01 ? 'text-amber-400' : 'text-slate-300'
              }`}>
                {userBalance.net > 0.01
                  ? `+${formatCurrency(userBalance.net, displayCurrency)}`
                  : formatCurrency(Math.abs(userBalance.net) <= 0.01 ? 0 : userBalance.net, displayCurrency)}
              </div>
              <span className="text-[11px] text-slate-300">
                {userBalance.net > 0.01 ? 'You are owed' : userBalance.net < -0.01 ? 'You owe group' : 'All settled'}
              </span>
            </div>
          </div>

          {/* Trip Burn Rate, Category Insights, CSV Export & Print (3D) */}
          <LedgerInsightsStrip
            expenses={expenses}
            displayCurrency={displayCurrency}
            plnPerUnit={plnPerUnit}
            totalExpeditionInDisplay={totalExpeditionInDisplay}
            tripDays={10}
            onExportCsv={handleExportCsv}
            onPrint={handlePrint}
          />

          {/* Timing, Category Filter & Search */}
          <div className="space-y-2.5 border-b border-white/10 pb-3 print:hidden">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center p-1 rounded-xl bg-slate-950/80 border border-white/10 text-xs">
                {[
                  { id: 'all', label: `All (${expenses.length})` },
                  { id: 'prepaid', label: `Prepaid (${expenses.filter((e) => getExpenseTiming(e) === 'prepaid').length})` },
                  { id: 'on_trip', label: `On-Trip (${expenses.filter((e) => getExpenseTiming(e) === 'on_trip').length})` },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setTimingFilter(opt.id)}
                    className={`px-3 py-1.5 rounded-lg font-bold whitespace-nowrap cursor-pointer transition-all ${
                      timingFilter === opt.id
                        ? opt.id === 'on_trip'
                          ? 'bg-teal-500/20 text-teal-200 border border-teal-500/40'
                          : opt.id === 'prepaid'
                            ? 'bg-indigo-500/20 text-indigo-200 border border-indigo-500/40'
                            : 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-slate-400 font-mono">
                Showing {overviewFilteredExpenses.length} of {expenses.length}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center space-x-1 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
              {CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategory(cat.id)}
                  className={`px-3 py-1.5 min-h-[38px] rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                    selectedCategory === cat.id
                      ? 'bg-amber-500 text-slate-950 shadow-sm'
                      : 'text-slate-300 hover:text-white hover:bg-white/5'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64 shrink-0">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search expenses... (/)"
                aria-label="Search expenses"
                className="w-full pl-8 pr-8 py-2 rounded-xl bg-slate-950/90 border border-white/10 text-base sm:text-xs text-white placeholder-slate-400 focus:outline-none focus:border-amber-400/60"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear expense search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          </div>

          {overviewFilteredExpenses.length === 0 ? (
            <div className="p-8 sm:p-12 text-center rounded-2xl glass-panel border border-white/10 bg-slate-900/40 space-y-3">
              <Receipt className="w-10 h-10 text-slate-400 mx-auto" />
              <h4 className="text-lg font-bold text-white">No expenses match your filter</h4>
              <p className="text-xs sm:text-sm text-slate-400 max-w-sm mx-auto">
                Add shared hotel stays, train tickets, and dining purchases to track balances automatically.
              </p>
              {!isViewer && (
                <button
                  type="button"
                  onClick={() => handleOpenAddModal()}
                  className="px-4 py-2 min-h-[40px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs inline-flex items-center space-x-1.5 shadow-md cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add Expense</span>
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              {overviewFilteredExpenses.map(renderExpenseCard)}
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Expense Modal */}
      {isAddModalOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in overflow-y-auto">
          <div className="glass-panel w-full max-w-lg max-h-[90dvh] flex flex-col rounded-3xl border border-amber-500/30 bg-slate-900 shadow-2xl overflow-hidden my-auto">
            <form onSubmit={handleSaveExpense} className="flex flex-col max-h-[90dvh] h-full text-xs sm:text-sm">
              <div className="flex items-center justify-between border-b border-white/10 px-5 sm:px-6 py-4 flex-shrink-0 bg-slate-900">
                <h3 className="text-lg font-black text-white flex items-center space-x-2">
                  {editingExpense ? (
                    <>
                      <Edit2 className="w-5 h-5 text-amber-400" />
                      <span>Edit Expense</span>
                    </>
                  ) : (
                    <>
                      <Receipt className="w-5 h-5 text-amber-400" />
                      <span>Add Trip Expense</span>
                    </>
                  )}
                </h3>
                <button
                  type="button"
                  onClick={() => { setIsAddModalOpen(false); setEditingExpense(null); }}
                  aria-label="Close modal"
                  className="w-10 h-10 min-h-[44px] min-w-[44px] rounded-full flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
                >
                  ✕
                </button>
              </div>

              <div className="overflow-y-auto px-5 sm:px-6 py-4 space-y-4 flex-1">
                <div>
                  <label className="block font-bold text-slate-300 mb-1">Description</label>
                  <input
                    type="text"
                    required
                    value={formDesc}
                    onChange={(e) => setFormDesc(e.target.value)}
                    placeholder="e.g. PKP Intercity Wroclaw to Poznan"
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white placeholder-slate-400 focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-slate-300 mb-1">Amount</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={formAmount}
                      onChange={(e) => setFormAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white placeholder-slate-400 focus:outline-none focus:border-amber-400 font-mono text-base sm:text-sm"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-slate-300 mb-1">Currency</label>
                    <select
                      value={formCurrency}
                      onChange={(e) => setFormCurrency(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                    >
                      {CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                </div>

                {/* Live FX Conversion & Optional Manual Rate Override (3B) */}
                {formCurrency !== 'USD' && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-300">Live NBP estimate:</span>
                      <span className="font-mono font-bold text-white">
                        {Number(formAmount) > 0
                          ? `≈ ${formatCurrency(convertCurrency(formAmount, formCurrency, displayCurrency, plnPerUnit), displayCurrency)}`
                          : `1 ${formCurrency} ≈ ${convertCurrency(1, formCurrency, 'USD', plnPerUnit).toFixed(4)} USD`}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="text-[11px] text-amber-200 whitespace-nowrap">
                        Manual rate (1 {formCurrency} = USD):
                      </label>
                      <input
                        type="number"
                        step="0.0001"
                        min="0.0001"
                        value={formManualRate}
                        onChange={(e) => setFormManualRate(e.target.value)}
                        placeholder={convertCurrency(1, formCurrency, 'USD', plnPerUnit).toFixed(4)}
                        className="flex-1 min-w-0 px-2 py-1 rounded-lg bg-slate-950 border border-amber-500/30 text-white font-mono text-base sm:text-xs focus:outline-none focus:border-amber-400"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="block font-bold text-slate-300 mb-1">Expense Timing</label>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { id: 'prepaid', label: 'Prepaid (Before Trip)' },
                      { id: 'on_trip', label: 'On-Trip (During Trip)' },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setFormTiming(opt.id)}
                        className={`px-3 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                          formTiming === opt.id
                            ? opt.id === 'on_trip'
                              ? 'bg-teal-500/20 text-teal-200 border-teal-500/50'
                              : 'bg-indigo-500/20 text-indigo-200 border-indigo-500/50'
                            : 'bg-slate-950 text-slate-300 border-white/15 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block font-bold text-slate-300 mb-1">Category</label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                  >
                    {CATEGORIES.filter((c) => c.id !== 'all').map((c) => (
                      <option key={c.id} value={c.id}>{c.label}</option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-slate-300 mb-1">Who Paid?</label>
                    <select
                      value={formPayer || currentUserId}
                      onChange={(e) => setFormPayer(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                    >
                      {participants.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.id === currentUserId ? `You (${p.name})` : p.name}
                        </option>
                      ))}
                      {formPayer && !participants.some((p) => p.id === formPayer) && (
                        <option value={formPayer}>{editingExpense?.paid_by_name || 'Former Collaborator'}</option>
                      )}
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-slate-300 mb-1">Split Strategy</label>
                    <select
                      value={formSplitType}
                      onChange={(e) => setFormSplitType(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                    >
                      <option value="equal">
                        {participants.length > 1 ? `Split Equally (${participants.length}-way)` : 'Full Amount (Solo)'}
                      </option>
                      <option value="self">Paid for Payer Only</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                  <div>
                    <label className="font-bold text-slate-300 flex items-center space-x-1.5 text-xs sm:text-sm mb-1">
                      <ShoppingCart className="w-3.5 h-3.5 text-sky-400" />
                      <span>Site / Vendor</span>
                    </label>
                    <input
                      type="text"
                      list="trip-booking-sites-list"
                      value={formSite}
                      onChange={(e) => setFormSite(e.target.value)}
                      placeholder="e.g. Booking.com, PKP"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white placeholder-slate-400 focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                    />
                    <datalist id="trip-booking-sites-list">
                      {availableBookingSites.map((site) => <option key={site} value={site} />)}
                    </datalist>
                    <div className="flex flex-wrap gap-1 mt-1.5 max-h-20 overflow-y-auto">
                      {availableBookingSites.map((site) => (
                        <button
                          key={site}
                          type="button"
                          onClick={() => setFormSite(site)}
                          className={`px-1.5 py-0.5 rounded text-[10px] border cursor-pointer ${
                            formSite === site
                              ? 'bg-sky-500/20 text-sky-300 border-sky-500/50 font-bold'
                              : 'bg-white/5 text-slate-300 border-white/10 hover:text-white'
                          }`}
                        >
                          {site}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="font-bold text-slate-300 flex items-center space-x-1.5 text-xs sm:text-sm mb-1">
                      <CreditCard className="w-3.5 h-3.5 text-amber-400" />
                      <span>Payment Method</span>
                    </label>
                    <input
                      type="text"
                      list="trip-payment-methods-list"
                      value={formPaymentMethod}
                      onChange={(e) => setFormPaymentMethod(e.target.value)}
                      placeholder="e.g. Visa, Apple Pay, Cash"
                      className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white placeholder-slate-400 focus:outline-none focus:border-amber-400 text-base sm:text-sm"
                    />
                    <datalist id="trip-payment-methods-list">
                      {availablePaymentMethods.map((m) => <option key={m} value={m} />)}
                    </datalist>
                    <div className="flex flex-wrap gap-1 mt-1.5 max-h-20 overflow-y-auto">
                      {availablePaymentMethods.map((m) => {
                        const isSelected = formPaymentMethod.toLowerCase() === m.toLowerCase();
                        const isRemovable = savedPaymentMethods.some((s) => s.toLowerCase() === m.toLowerCase());
                        return (
                          <span
                            key={m}
                            onClick={() => setFormPaymentMethod(m)}
                            className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] border cursor-pointer ${
                              isSelected
                                ? 'bg-amber-500 text-slate-950 border-amber-400 font-bold'
                                : 'bg-white/5 text-slate-300 border-white/10 hover:text-white'
                            }`}
                          >
                            <span>{m}</span>
                            {isRemovable && !isSelected && (
                              <button
                                type="button"
                                onClick={(e) => removeTripPaymentMethod(m, e)}
                                className="ml-1 text-slate-400 hover:text-rose-400 cursor-pointer"
                                aria-label={`Remove ${m}`}
                              >
                                <X className="w-2.5 h-2.5" />
                              </button>
                            )}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              <div className="border-t border-white/10 px-5 sm:px-6 py-3.5 bg-slate-900/95 flex items-center justify-end space-x-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => { setIsAddModalOpen(false); setEditingExpense(null); }}
                  className="px-4 py-2 min-h-[40px] rounded-xl text-slate-300 hover:text-white hover:bg-white/5 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 min-h-[40px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold shadow-md cursor-pointer disabled:opacity-50"
                >
                  {isSubmitting ? 'Saving...' : editingExpense ? 'Update Expense' : 'Save Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Total / Partial Transfer Settle Modal (3A) */}
      {isSettleModalOpen && activeTransferToSettle && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in overflow-y-auto">
          <div className="glass-panel w-full max-w-sm max-h-[90dvh] overflow-y-auto p-6 rounded-3xl border border-emerald-500/30 bg-slate-900 shadow-2xl space-y-4 my-auto">
            <div>
              <h3 className="text-base sm:text-lg font-black text-white flex items-center space-x-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                <span>Record Settlement Payment</span>
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                Pay the full remaining balance or enter a partial payment amount.
              </p>
            </div>

            <div className="p-3.5 rounded-2xl bg-slate-950 border border-white/10 space-y-1">
              <div className="text-sm font-bold text-white flex items-center space-x-2">
                <span className="text-amber-300">{activeTransferToSettle.fromUserName}</span>
                <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                <span className="text-emerald-400">{activeTransferToSettle.toUserName}</span>
              </div>
              <div className="text-xs text-slate-400 font-mono">
                Remaining: {formatCurrency(activeTransferToSettle.amount, activeTransferToSettle.currency)}
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">
                Amount ({activeTransferToSettle.currency})
              </label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                max={Number(activeTransferToSettle.amount).toFixed(2)}
                value={settleAmountInput}
                onChange={(e) => setSettleAmountInput(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white font-mono text-base sm:text-sm focus:outline-none focus:border-emerald-400"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">Payment Method</label>
              <select
                value={settleMethod}
                onChange={(e) => setSettleMethod(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white text-base sm:text-xs focus:outline-none focus:border-emerald-400"
              >
                {Object.entries(SETTLE_METHOD_MAP)
                  .filter(([k]) => !['apple_cash', 'revolut', 'blik', 'transfer'].includes(k))
                  .map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
              </select>
            </div>

            <div className="pt-2 flex items-center justify-end space-x-2">
              <button
                type="button"
                onClick={() => { setIsSettleModalOpen(false); setActiveTransferToSettle(null); }}
                className="px-3 py-2 min-h-[44px] rounded-xl text-slate-300 hover:text-white text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSettleUp}
                disabled={isSubmitting}
                className="px-4 py-2 min-h-[44px] rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs shadow-md cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? 'Recording...' : 'Confirm Payment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Item-by-Item Full / Partial Settle Modal (3A) */}
      {activeItemToSettle && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in overflow-y-auto">
          <div className="glass-panel w-full max-w-sm max-h-[90dvh] overflow-y-auto p-6 rounded-3xl border border-amber-500/40 bg-slate-900 shadow-2xl space-y-4 my-auto">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h3 className="text-base sm:text-lg font-black text-white flex items-center space-x-2">
                <Receipt className="w-5 h-5 text-amber-400" />
                <span>Settle Item Split</span>
              </h3>
              <button
                type="button"
                onClick={() => setActiveItemToSettle(null)}
                aria-label="Close modal"
                className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-400 hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-3.5 rounded-2xl bg-slate-950 border border-white/10 space-y-1.5">
              <div className="text-sm font-bold text-white truncate">
                {activeItemToSettle.expense.description}
              </div>
              <div className="flex items-center justify-between text-xs pt-1 border-t border-white/5">
                <span className="text-amber-300 font-bold">{activeItemToSettle.split.user_name}</span>
                <span className="text-slate-400">pays</span>
                <span className="text-emerald-400 font-bold">{activeItemToSettle.expense.paid_by_name}</span>
              </div>
              <div className="text-xs font-mono text-slate-300">
                Remaining: {formatCurrency(activeItemToSettle.remaining, activeItemToSettle.expense.currency_original || DEFAULT_CURRENCY)}
                {activeItemToSettle.settledSoFar > 0 && (
                  <span className="text-emerald-300 ml-2">
                    ({formatCurrency(activeItemToSettle.settledSoFar, activeItemToSettle.expense.currency_original || DEFAULT_CURRENCY)} already paid)
                  </span>
                )}
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">
                Payment Amount ({activeItemToSettle.expense.currency_original || DEFAULT_CURRENCY})
              </label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                max={activeItemToSettle.remaining.toFixed(2)}
                value={settleAmountInput}
                onChange={(e) => setSettleAmountInput(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white font-mono text-base sm:text-sm focus:outline-none focus:border-amber-400"
              />
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-300 mb-1">Payment Method</label>
              <select
                value={settleMethod}
                onChange={(e) => setSettleMethod(e.target.value)}
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-white/15 text-white text-base sm:text-xs focus:outline-none focus:border-amber-400"
              >
                {Object.entries(SETTLE_METHOD_MAP)
                  .filter(([k]) => !['apple_cash', 'revolut', 'blik', 'transfer'].includes(k))
                  .map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
              </select>
            </div>

            <div className="pt-2 flex items-center justify-end space-x-2">
              <button
                type="button"
                onClick={() => setActiveItemToSettle(null)}
                className="px-3 py-2 min-h-[44px] rounded-xl text-slate-300 hover:text-white text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmItemSettle}
                disabled={isSubmitting}
                className="px-4 py-2 min-h-[44px] rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs shadow-md cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? 'Recording...' : 'Confirm Payment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Action Modal (replaces window.confirm) */}
      {confirmState && (
        <div className="fixed inset-0 z-[115] flex items-center justify-center p-3 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
          <div className="glass-panel w-full max-w-sm p-5 sm:p-6 rounded-3xl border border-rose-500/30 bg-slate-900 shadow-2xl space-y-4">
            <h3 className="text-base font-black text-white">{confirmState.title}</h3>
            <p className="text-xs text-slate-300 leading-relaxed">{confirmState.message}</p>
            <div className="flex items-center justify-end space-x-2 pt-1">
              <button
                type="button"
                onClick={() => setConfirmState(null)}
                className="px-3 py-2 min-h-[40px] rounded-xl text-slate-300 hover:text-white text-xs cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={confirmState.onConfirm}
                disabled={isSubmitting}
                className="px-4 py-2 min-h-[40px] rounded-xl bg-rose-500 hover:bg-rose-400 text-white font-bold text-xs cursor-pointer disabled:opacity-50"
              >
                {isSubmitting ? 'Working...' : confirmState.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Share Settle-Up Card Modal (3E) */}
      <ShareSettleModal
        isOpen={Boolean(shareTransfer)}
        onClose={() => setShareTransfer(null)}
        transfer={shareTransfer}
        displayCurrency={displayCurrency}
        plnPerUnit={plnPerUnit}
      />
    </div>
  );
}
