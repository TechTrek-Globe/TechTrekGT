import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  X, Loader2, AlertCircle, CheckCircle2, Search, PackagePlus,
  Link2, Receipt, ExternalLink, ChevronDown, ChevronUp, RefreshCw
} from 'lucide-react';
import {
  getEnrichedItems,
  getSales,
  createItem,
  createSale,
  updateSale,
  runAttentionDetection
} from '../../utils/auctionApi';
import { formatEasternDateTime } from '../../utils/dateFormat';
import { fmtCurrency } from '../../utils/formulaPreview';
import { resolvePlatformSaleDefaults } from '../../utils/platformSaleDefaults';
import {
  toEasternDateInputValue,
  selectDefaultUnmatchedOrderTab
} from '../../utils/attentionHelpers';
import { useInventory } from '../../context/InventoryContext';

const TABS = [
  { id: 'existing_item', label: 'Record Sale (Existing Item)', shortLabel: 'Existing Item', icon: Receipt },
  { id: 'create_and_record', label: 'Create Item + Sale', shortLabel: 'New Item + Sale', icon: PackagePlus },
  { id: 'link_sale', label: 'Link to Existing Sale', shortLabel: 'Link Sale', icon: Link2 }
];

export function FixUnmatchedOrderModal({
  isOpen,
  attentionItem,
  onClose,
  onResolved,
  onOpenShipping
}) {
  const ev = attentionItem?.evidence || {};
  const orderId = String(ev.ebay_order_id || '').trim();
  const listingId = String(ev.ebay_listing_id || '').trim();
  const titleSnapshot = String(ev.title_snapshot || ev.item_name || '').trim();
  const grossAmt = Number(ev.gross_item_amount || 0);
  const buyerShipAmt = Number(ev.buyer_shipping_amount || 0);
  const orderBuyer = String(ev.buyer_handle || '').trim();
  const orderCreatedAt = ev.order_created_at || '';

  let inventoryCtx = null;
  try { inventoryCtx = useInventory(); } catch (_) {}
  const platforms = inventoryCtx?.platforms || [];

  const [activeTab, setActiveTab] = useState('existing_item');
  const [loadingData, setLoadingData] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [activeItems, setActiveItems] = useState([]);
  const [salesList, setSalesList] = useState([]);
  const [listingIdTakenBySoldItem, setListingIdTakenBySoldItem] = useState(false);

  // Tab A: Existing item selection
  const [itemSearch, setItemSearch] = useState('');
  const [selectedItemId, setSelectedItemId] = useState('');

  // Tab B: New item fields
  const [newItemName, setNewItemName] = useState('');
  const [newItemCost, setNewItemCost] = useState('0.00');
  const [newItemSource, setNewItemSource] = useState('');
  const [newItemCategory, setNewItemCategory] = useState('');
  const [newItemNotes, setNewItemNotes] = useState('');
  const [linkListingIdOnNewItem, setLinkListingIdOnNewItem] = useState(false);
  const [createdItemId, setCreatedItemId] = useState(null);

  // Tab C: Existing sale selection
  const [saleSearch, setSaleSearch] = useState('');
  const [showLinkedSales, setShowLinkedSales] = useState(false);
  const [selectedSaleId, setSelectedSaleId] = useState('');

  // Shared sale fields (Tabs A & B)
  const [saleDate, setSaleDate] = useState('');
  const [grossSalePrice, setGrossSalePrice] = useState('');
  const [buyerShippingPaid, setBuyerShippingPaid] = useState('0.00');
  const [actualShippingCost, setActualShippingCost] = useState('0.00');
  const [buyerHandle, setBuyerHandle] = useState('');
  const [platformFeePct, setPlatformFeePct] = useState('13.6');
  const [platformFlatFee, setPlatformFlatFee] = useState('0.40');
  const [showFeeDetails, setShowFeeDetails] = useState(false);

  // Submit state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  const loadReqIdRef = useRef(0);
  const closeBtnRef = useRef(null);

  const selectedItem = useMemo(
    () => activeItems.find(it => it.id === selectedItemId) || null,
    [activeItems, selectedItemId]
  );

  const selectedSale = useMemo(
    () => salesList.find(s => s.id === selectedSaleId) || null,
    [salesList, selectedSaleId]
  );

  const hydrateData = useCallback(async () => {
    if (!isOpen || !attentionItem) return;
    const reqId = ++loadReqIdRef.current;
    setLoadingData(true);
    setLoadError('');
    try {
      const [itemsRes, salesRes] = await Promise.all([
        getEnrichedItems({ limit: 200 }),
        getSales({ limit: 200 })
      ]);
      if (reqId !== loadReqIdRef.current) return;

      const loadedItems = (itemsRes?.items || []).filter(
        it => it && String(it.status || '').toLowerCase() !== 'sold'
      );
      const loadedSales = salesRes?.sales || [];

      setActiveItems(loadedItems);
      setSalesList(loadedSales);

      const pick = selectDefaultUnmatchedOrderTab(
        { ...ev, item_id: attentionItem.item_id },
        loadedItems,
        loadedSales
      );
      setActiveTab(pick.defaultTab);
      setListingIdTakenBySoldItem(pick.listingIdTakenBySoldItem);
      setLinkListingIdOnNewItem(Boolean(listingId) && !pick.listingIdTakenBySoldItem);
      if (pick.matchedItem) {
        setSelectedItemId(pick.matchedItem.id);
        const defaults = resolvePlatformSaleDefaults('eBay', platforms, pick.matchedItem);
        setPlatformFeePct(defaults.platformFeePct);
        setPlatformFlatFee(defaults.platformFlatFee);
      } else {
        setSelectedItemId('');
      }
      if (pick.matchedSale) {
        setSelectedSaleId(pick.matchedSale.id);
      } else {
        setSelectedSaleId('');
      }
    } catch (e) {
      if (reqId === loadReqIdRef.current) {
        setLoadError(e?.message || 'Failed to load inventory and sales records.');
      }
    } finally {
      if (reqId === loadReqIdRef.current) setLoadingData(false);
    }
  }, [isOpen, attentionItem, listingId, platforms]);

  // Reset form state whenever modal opens for a target
  useEffect(() => {
    if (!isOpen || !attentionItem) return;
    const defaults = resolvePlatformSaleDefaults('eBay', platforms, null);
    setSaleDate(toEasternDateInputValue(orderCreatedAt));
    setGrossSalePrice(grossAmt > 0 ? grossAmt.toFixed(2) : '');
    setBuyerShippingPaid(buyerShipAmt > 0 ? buyerShipAmt.toFixed(2) : '0.00');
    setActualShippingCost('0.00');
    setBuyerHandle(orderBuyer);
    setPlatformFeePct(defaults.platformFeePct);
    setPlatformFlatFee(defaults.platformFlatFee);
    setShowFeeDetails(false);

    setNewItemName(titleSnapshot);
    setNewItemCost('0.00');
    setNewItemSource('');
    setNewItemCategory('');
    setNewItemNotes('');
    setCreatedItemId(null);

    setItemSearch('');
    setSaleSearch('');
    setShowLinkedSales(false);
    setSubmitError('');

    hydrateData();
  }, [isOpen, attentionItem?.id]);

  // Escape key & focus management
  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(() => closeBtnRef.current?.focus?.(), 20);
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [isOpen, submitting, onClose]);

  const handleSelectExistingItem = (it) => {
    setSelectedItemId(it.id);
    const defaults = resolvePlatformSaleDefaults('eBay', platforms, it);
    setPlatformFeePct(defaults.platformFeePct);
    setPlatformFlatFee(defaults.platformFlatFee);
  };

  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    const list = activeItems.filter(it => {
      if (!q) return true;
      return `${it.item_name || ''} ${it.sku || ''} ${it.ebay_listing_id || ''} ${it.category || ''}`
        .toLowerCase()
        .includes(q);
    });
    return [...list].sort((a, b) => {
      const aMatch = listingId && String(a.ebay_listing_id || '').trim() === listingId ? 1 : 0;
      const bMatch = listingId && String(b.ebay_listing_id || '').trim() === listingId ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      const aListed = a.status === 'Listed' ? 1 : 0;
      const bListed = b.status === 'Listed' ? 1 : 0;
      return bListed - aListed;
    });
  }, [activeItems, itemSearch, listingId]);

  const filteredSales = useMemo(() => {
    const q = saleSearch.trim().toLowerCase();
    const list = salesList.filter(s => {
      if (!showLinkedSales && String(s.ebay_order_id || '').trim() !== '') return false;
      if (!q) return true;
      return `${s.item_name || ''} ${s.sku || ''} ${s.buyer_handle || ''} ${s.platform || ''} ${s.sale_date || ''}`
        .toLowerCase()
        .includes(q);
    });
    return [...list].sort((a, b) => {
      const aClose = grossAmt > 0 && Math.abs(Number(a.gross_sale_price || 0) - grossAmt) <= 0.05 ? 1 : 0;
      const bClose = grossAmt > 0 && Math.abs(Number(b.gross_sale_price || 0) - grossAmt) <= 0.05 ? 1 : 0;
      if (aClose !== bClose) return bClose - aClose;
      return String(b.sale_date || '').localeCompare(String(a.sale_date || ''));
    });
  }, [salesList, saleSearch, showLinkedSales, grossAmt]);

  const livePreview = useMemo(() => {
    const gross = parseFloat(grossSalePrice) || 0;
    const bShip = parseFloat(buyerShippingPaid) || 0;
    const aShip = parseFloat(actualShippingCost) || 0;
    const fPct = (parseFloat(platformFeePct) || 0) / 100;
    const fFlat = parseFloat(platformFlatFee) || 0;
    const estFees = (gross + bShip) * fPct + fFlat;
    const netProceeds = gross + bShip - aShip - estFees;
    const cost = activeTab === 'existing_item'
      ? Number(selectedItem?.bundle_landed_cost ?? selectedItem?.true_total_cost ?? 0)
      : (parseFloat(newItemCost) || 0);
    const netProfit = netProceeds - cost;
    return { estFees, netProceeds, cost, netProfit };
  }, [grossSalePrice, buyerShippingPaid, actualShippingCost, platformFeePct, platformFlatFee, activeTab, selectedItem, newItemCost]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!orderId) {
      setSubmitError('Missing eBay Order ID on this attention card.');
      return;
    }
    setSubmitError('');

    if (activeTab === 'existing_item') {
      if (!selectedItem) {
        setSubmitError('Select an inventory item to record this sale against.');
        return;
      }
      const gross = parseFloat(grossSalePrice);
      if (!Number.isFinite(gross) || gross < 0) {
        setSubmitError('Enter a valid gross sale price.');
        return;
      }
      if (!saleDate) {
        setSubmitError('Select a sale date.');
        return;
      }

      setSubmitting(true);
      try {
        const saleRes = await createSale({
          item_id: selectedItem.id,
          sale_date: saleDate,
          platform: 'eBay',
          buyer_handle: buyerHandle.trim() || undefined,
          gross_sale_price: gross,
          buyer_shipping_paid: parseFloat(buyerShippingPaid) || 0,
          actual_shipping_cost: parseFloat(actualShippingCost) || 0,
          platform_fee_pct: (parseFloat(platformFeePct) || 0) / 100,
          platform_flat_fee: parseFloat(platformFlatFee) || 0,
          ebay_order_id: orderId,
          ebay_order_id_source: 'manual'
        });

        let refreshNote = 'Attention warning cleared.';
        try {
          await runAttentionDetection({ mode: 'd1_only' });
        } catch (_) {
          refreshNote = 'Run detection to refresh the Attention Queue.';
        }

        await onResolved?.({
          action: 'existing_item',
          sale: saleRes?.sale,
          message: `Recorded eBay sale for "${selectedItem.item_name}" and linked order ${orderId}. ${refreshNote}`
        });
      } catch (err) {
        setSubmitError(err?.message || 'Failed to record sale.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (activeTab === 'create_and_record') {
      const cleanName = newItemName.trim();
      if (!cleanName) {
        setSubmitError('Enter an item name.');
        return;
      }
      const cost = parseFloat(newItemCost);
      if (!Number.isFinite(cost) || cost < 0) {
        setSubmitError('Purchase cost must be 0 or greater.');
        return;
      }
      const gross = parseFloat(grossSalePrice);
      if (!Number.isFinite(gross) || gross < 0) {
        setSubmitError('Enter a valid gross sale price.');
        return;
      }
      if (!saleDate) {
        setSubmitError('Select a sale date.');
        return;
      }

      setSubmitting(true);
      try {
        let targetItemId = createdItemId;
        if (!targetItemId) {
          const itemPayload = {
            item_name: cleanName,
            unit_price: cost,
            true_total_cost: cost,
            status: linkListingIdOnNewItem && listingId ? 'Listed' : 'Available',
            platform: 'eBay',
            date_acquired: saleDate,
            ...(linkListingIdOnNewItem && listingId ? { ebay_listing_id: listingId } : {}),
            ...(newItemSource.trim() ? { source_vendor: newItemSource.trim() } : {}),
            ...(newItemCategory.trim() ? { category: newItemCategory.trim() } : {}),
            ...(newItemNotes.trim() ? { notes: newItemNotes.trim() } : {})
          };
          const created = await createItem(itemPayload);
          targetItemId = created?.item?.id;
          if (!targetItemId) {
            throw new Error('Item creation succeeded without returning an item ID.');
          }
          setCreatedItemId(targetItemId);
        }

        const saleRes = await createSale({
          item_id: targetItemId,
          sale_date: saleDate,
          platform: 'eBay',
          buyer_handle: buyerHandle.trim() || undefined,
          gross_sale_price: gross,
          buyer_shipping_paid: parseFloat(buyerShippingPaid) || 0,
          actual_shipping_cost: parseFloat(actualShippingCost) || 0,
          platform_fee_pct: (parseFloat(platformFeePct) || 0) / 100,
          platform_flat_fee: parseFloat(platformFlatFee) || 0,
          ebay_order_id: orderId,
          ebay_order_id_source: 'manual'
        });

        let refreshNote = 'Attention warning cleared.';
        try {
          await runAttentionDetection({ mode: 'd1_only' });
        } catch (_) {
          refreshNote = 'Run detection to refresh the Attention Queue.';
        }

        await onResolved?.({
          action: 'create_and_record',
          sale: saleRes?.sale,
          message: `Created "${cleanName}", recorded the eBay sale, and linked order ${orderId}. ${refreshNote}`
        });
      } catch (err) {
        setSubmitError(err?.message || 'Failed to create item and record sale.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (activeTab === 'link_sale') {
      if (!selectedSale) {
        setSubmitError('Select a sale from your Sales Log to link this order.');
        return;
      }
      setSubmitting(true);
      try {
        const updatePayload = {
          ebay_order_id: orderId,
          ebay_order_id_source: 'manual',
          ...(!selectedSale.buyer_handle && buyerHandle.trim() ? { buyer_handle: buyerHandle.trim() } : {})
        };
        const updated = await updateSale(selectedSale.id, updatePayload);

        let refreshNote = 'Attention warning cleared.';
        try {
          await runAttentionDetection({ mode: 'd1_only' });
        } catch (_) {
          refreshNote = 'Run detection to refresh the Attention Queue.';
        }

        await onResolved?.({
          action: 'link_sale',
          sale: updated?.sale,
          message: `Linked eBay order ${orderId} to sale "${selectedSale.item_name || selectedSale.id}". ${refreshNote}`
        });
      } catch (err) {
        setSubmitError(err?.message || 'Failed to link existing sale.');
      } finally {
        setSubmitting(false);
      }
    }
  };

  if (!isOpen || !attentionItem || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-sm overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fix-unmatched-order-title"
      onClick={(e) => { if (e.target === e.currentTarget && !submitting) onClose?.(); }}
    >
      <div className="w-full max-w-2xl rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl overflow-hidden my-auto max-h-[92dvh] flex flex-col">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-4 py-3.5 sm:px-5 sm:py-4 border-b border-slate-800 bg-slate-950/50 shrink-0">
          <div className="min-w-0">
            <h2 id="fix-unmatched-order-title" className="text-base font-bold text-white">
              Record or Link Paid eBay Order
            </h2>
            <p className="text-xs text-slate-300 mt-0.5">
              Connect this paid eBay order to your Sales Log so inventory, profit, and Attention alerts stay in sync.
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            disabled={submitting}
            onClick={() => onClose?.()}
            aria-label="Close modal"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer flex-shrink-0 disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Order Snapshot Summary */}
        <div className="px-4 py-3 sm:px-5 bg-slate-950/70 border-b border-slate-800/80 space-y-1.5 shrink-0">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="text-xs font-semibold text-white break-words flex-1 min-w-0">
              {titleSnapshot || `eBay Order ${orderId}`}
            </p>
            <span className="text-xs font-mono font-bold text-amber-300 whitespace-nowrap">
              {fmtCurrency(grossAmt)}
              {buyerShipAmt > 0 ? ` + ${fmtCurrency(buyerShipAmt)} ship` : ''}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-300 font-mono">
            <span>Order: <strong className="text-slate-100">{orderId}</strong></span>
            {listingId && (
              <a
                href={`https://www.ebay.com/itm/${encodeURIComponent(listingId)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-cyan-300 hover:text-cyan-200 inline-flex items-center gap-1 underline"
              >
                Listing #{listingId} <ExternalLink className="w-3 h-3" />
              </a>
            )}
            {orderBuyer && <span>Buyer: <strong className="text-slate-100">{orderBuyer}</strong></span>}
            {orderCreatedAt && <span>Paid: {formatEasternDateTime(orderCreatedAt)}</span>}
          </div>
        </div>

        {/* Mode Tabs */}
        <div className="px-4 pt-3 sm:px-5 shrink-0">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5" role="tablist" aria-label="Resolution method">
            {TABS.map(tab => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => { setActiveTab(tab.id); setSubmitError(''); }}
                  className={`px-3 py-2 rounded-xl text-xs font-semibold flex items-center justify-center sm:justify-start gap-1.5 border transition-all cursor-pointer ${
                    active
                      ? 'bg-amber-500/20 text-amber-200 border-amber-500/50'
                      : 'bg-slate-950/60 text-slate-300 border-slate-800 hover:bg-slate-800/70'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="truncate">{tab.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
          {loadError && (
            <div role="alert" className="p-3 rounded-xl bg-red-950/50 border border-red-500/40 text-red-200 text-xs flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-400" />
                <span className="break-words">{loadError}</span>
              </span>
              <button
                type="button"
                onClick={hydrateData}
                className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-100 text-[11px] font-semibold flex items-center gap-1 cursor-pointer flex-shrink-0"
              >
                <RefreshCw className="w-3 h-3" /> Retry
              </button>
            </div>
          )}

          {submitError && (
            <div role="alert" className="p-3 rounded-xl bg-red-950/50 border border-red-500/40 text-red-200 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 flex-shrink-0 text-red-400 mt-0.5" />
              <span className="break-words">{submitError}</span>
            </div>
          )}

          {loadingData ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-300">
              <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
              <span>Checking your inventory and Sales Log for matches...</span>
            </div>
          ) : (
            <>
              {/* TAB A: RECORD SALE FOR EXISTING ITEM */}
              {activeTab === 'existing_item' && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-200 mb-1.5">
                      Choose Inventory Item (Available / Listed)
                    </label>
                    <div className="relative mb-2">
                      <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                      <input
                        type="text"
                        value={itemSearch}
                        onChange={e => setItemSearch(e.target.value)}
                        placeholder="Search by title, SKU, or eBay Listing ID..."
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-8 pr-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-500"
                      />
                    </div>
                    <div className="max-h-44 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/70 divide-y divide-slate-800/70">
                      {filteredItems.length === 0 ? (
                        <div className="p-4 text-center text-xs text-slate-400">
                          No matching active inventory items found. Use <strong className="text-amber-300">New Item + Sale</strong> if this item was never added to Outpost.
                        </div>
                      ) : (
                        filteredItems.map(it => {
                          const isSelected = it.id === selectedItemId;
                          const isListingMatch = listingId && String(it.ebay_listing_id || '').trim() === listingId;
                          return (
                            <button
                              key={it.id}
                              type="button"
                              onClick={() => handleSelectExistingItem(it)}
                              className={`w-full text-left px-3 py-2.5 text-xs transition-colors flex items-start justify-between gap-2 cursor-pointer ${
                                isSelected ? 'bg-amber-500/15 border-l-2 border-amber-400' : 'hover:bg-slate-900/80'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  {it.sku && <span className="font-mono text-[11px] font-bold text-amber-300">{it.sku}</span>}
                                  <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px]">{it.status}</span>
                                  {isListingMatch && (
                                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-[10px] font-bold">
                                      Listing ID Match
                                    </span>
                                  )}
                                </div>
                                <p className="text-slate-100 font-medium break-words mt-0.5">{it.item_name}</p>
                              </div>
                              <div className="text-right font-mono text-[11px] text-slate-300 flex-shrink-0">
                                <div>Cost: {fmtCurrency(it.bundle_landed_cost ?? it.true_total_cost ?? 0)}</div>
                                {it.current_list_price != null && (
                                  <div className="text-slate-400">List: {fmtCurrency(it.current_list_price)}</div>
                                )}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* TAB B: CREATE ITEM + RECORD SALE */}
              {activeTab === 'create_and_record' && (
                <div className="space-y-3">
                  <p className="text-xs text-slate-300 bg-slate-950/60 border border-slate-800 rounded-xl p-2.5">
                    Use this when an item sold on eBay without ever being entered in Outpost inventory. Outpost will create the item and record the linked eBay sale in one step.
                  </p>
                  {createdItemId && (
                    <div className="p-2.5 rounded-xl bg-emerald-950/40 border border-emerald-500/35 text-emerald-200 text-xs flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 flex-shrink-0 text-emerald-400" />
                      <span>Item already created. Submitting will finish recording the sale without duplicating the item.</span>
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2">
                      <label htmlFor="fix-new-item-name" className="block text-xs font-semibold text-slate-200 mb-1">
                        Item Name *
                      </label>
                      <input
                        id="fix-new-item-name"
                        type="text"
                        value={newItemName}
                        onChange={e => setNewItemName(e.target.value)}
                        required
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label htmlFor="fix-new-item-cost" className="block text-xs font-semibold text-slate-200 mb-1">
                        Purchase Cost ($)
                      </label>
                      <input
                        id="fix-new-item-cost"
                        type="number"
                        step="0.01"
                        min="0"
                        value={newItemCost}
                        onChange={e => setNewItemCost(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 font-mono outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="fix-new-item-source" className="block text-xs font-semibold text-slate-300 mb-1">
                        Source / Vendor (optional)
                      </label>
                      <input
                        id="fix-new-item-source"
                        type="text"
                        value={newItemSource}
                        onChange={e => setNewItemSource(e.target.value)}
                        placeholder="e.g. Estate Sale, Personal Collection"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label htmlFor="fix-new-item-notes" className="block text-xs font-semibold text-slate-300 mb-1">
                        Notes (optional)
                      </label>
                      <input
                        id="fix-new-item-notes"
                        type="text"
                        value={newItemNotes}
                        onChange={e => setNewItemNotes(e.target.value)}
                        placeholder="Optional acquisition or item notes"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>
                  {listingId && (
                    <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={linkListingIdOnNewItem}
                        onChange={e => setLinkListingIdOnNewItem(e.target.checked)}
                        className="mt-0.5 rounded border-slate-600 bg-slate-950 text-amber-500"
                      />
                      <span>
                        Attach eBay Listing ID <span className="font-mono text-slate-100">#{listingId}</span> to the new item
                        {listingIdTakenBySoldItem && (
                          <span className="block text-[11px] text-amber-300 mt-0.5">
                            Another sold item already uses this Listing ID (e.g. multi-quantity listing), so it is left unchecked to avoid a duplicate ID conflict.
                          </span>
                        )}
                      </span>
                    </label>
                  )}
                </div>
              )}

              {/* TAB C: LINK TO EXISTING SALE */}
              {activeTab === 'link_sale' && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="block text-xs font-semibold text-slate-200">
                      Choose Sale Record from Sales Log
                    </label>
                    <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showLinkedSales}
                        onChange={e => setShowLinkedSales(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-950 text-amber-500"
                      />
                      <span>Show already-linked sales</span>
                    </label>
                  </div>
                  <div className="relative">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none" />
                    <input
                      type="text"
                      value={saleSearch}
                      onChange={e => setSaleSearch(e.target.value)}
                      placeholder="Search sales by item name, SKU, buyer, or date..."
                      className="w-full bg-slate-950 border border-slate-700 rounded-xl pl-8 pr-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-500"
                    />
                  </div>
                  <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/70 divide-y divide-slate-800/70">
                    {filteredSales.length === 0 ? (
                      <div className="p-4 text-center text-xs text-slate-400">
                        No unlinked sales match your search.
                      </div>
                    ) : (
                      filteredSales.map(s => {
                        const isSelected = s.id === selectedSaleId;
                        const isLikelyMatch = grossAmt > 0 && Math.abs(Number(s.gross_sale_price || 0) - grossAmt) <= 0.05 && !s.ebay_order_id;
                        return (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => setSelectedSaleId(s.id)}
                            className={`w-full text-left px-3 py-2.5 text-xs transition-colors flex items-start justify-between gap-2 cursor-pointer ${
                              isSelected ? 'bg-amber-500/15 border-l-2 border-amber-400' : 'hover:bg-slate-900/80'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {s.sku && <span className="font-mono text-[11px] font-bold text-amber-300">{s.sku}</span>}
                                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-200 text-[10px]">{s.platform || 'eBay'}</span>
                                {isLikelyMatch && (
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-[10px] font-bold">
                                    Likely Match
                                  </span>
                                )}
                                {s.ebay_order_id && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-mono text-[10px]">
                                    Order {s.ebay_order_id}
                                  </span>
                                )}
                              </div>
                              <p className="text-slate-100 font-medium break-words mt-0.5">{s.item_name || 'Untitled Sale'}</p>
                              <p className="text-[11px] text-slate-400 mt-0.5">
                                {s.sale_date || 'No date'}{s.buyer_handle ? ` | Buyer: ${s.buyer_handle}` : ''}
                              </p>
                            </div>
                            <div className="text-right font-mono text-xs font-bold text-slate-100 flex-shrink-0">
                              {fmtCurrency(Number(s.gross_sale_price || 0))}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {/* Shared Sale Fields for Tabs A & B */}
              {(activeTab === 'existing_item' || activeTab === 'create_and_record') && (
                <div className="space-y-3 pt-1 border-t border-slate-800/80">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label htmlFor="fix-sale-date" className="block text-xs font-semibold text-slate-200 mb-1">
                        Sale Date *
                      </label>
                      <input
                        id="fix-sale-date"
                        type="date"
                        value={saleDate}
                        onChange={e => setSaleDate(e.target.value)}
                        required
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 outline-none focus:border-amber-500"
                      />
                    </div>
                    <div>
                      <label htmlFor="fix-gross-price" className="block text-xs font-semibold text-amber-300 mb-1">
                        Gross Sale Price ($) *
                      </label>
                      <input
                        id="fix-gross-price"
                        type="number"
                        step="0.01"
                        min="0"
                        value={grossSalePrice}
                        onChange={e => setGrossSalePrice(e.target.value)}
                        required
                        className="w-full bg-slate-950 border border-amber-500/40 rounded-xl px-3 py-2 text-xs font-mono font-bold text-amber-200 outline-none focus:border-amber-400"
                      />
                    </div>
                    <div>
                      <label htmlFor="fix-buyer-handle" className="block text-xs font-semibold text-slate-200 mb-1">
                        Buyer Handle
                      </label>
                      <input
                        id="fix-buyer-handle"
                        type="text"
                        value={buyerHandle}
                        onChange={e => setBuyerHandle(e.target.value)}
                        placeholder="eBay buyer username"
                        className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>

                  {/* Collapsible Fees & Shipping */}
                  <div className="rounded-xl border border-slate-800 bg-slate-950/50 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowFeeDetails(v => !v)}
                      className="w-full px-3 py-2 text-xs font-semibold text-slate-300 hover:text-white flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span>
                        Shipping &amp; Estimated eBay Fees ({platformFeePct}% + ${Number(platformFlatFee || 0).toFixed(2)})
                      </span>
                      {showFeeDetails ? <ChevronUp className="w-3.5 h-3.5 text-amber-400" /> : <ChevronDown className="w-3.5 h-3.5 text-amber-400" />}
                    </button>
                    {showFeeDetails && (
                      <div className="p-3 border-t border-slate-800/80 grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">Buyer Shipping ($)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={buyerShippingPaid}
                            onChange={e => setBuyerShippingPaid(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-mono text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">Label Cost ($)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={actualShippingCost}
                            onChange={e => setActualShippingCost(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-mono text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">eBay Fee (%)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={platformFeePct}
                            onChange={e => setPlatformFeePct(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-mono text-slate-100"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-semibold text-slate-400 mb-1">Flat Fee ($)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={platformFlatFee}
                            onChange={e => setPlatformFlatFee(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-mono text-slate-100"
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Live Estimate Summary */}
                  <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xl bg-slate-950/70 border border-slate-800 text-[11px]">
                    <div>
                      <span className="text-slate-400 block text-[10px] uppercase">Est. Net Proceeds</span>
                      <span className="font-mono font-bold text-emerald-300">{fmtCurrency(livePreview.netProceeds)}</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block text-[10px] uppercase">Item Cost</span>
                      <span className="font-mono font-bold text-slate-200">{fmtCurrency(livePreview.cost)}</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block text-[10px] uppercase">Est. Net Profit</span>
                      <span className={`font-mono font-bold ${livePreview.netProfit >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                        {fmtCurrency(livePreview.netProfit)}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
            <div>
              {onOpenShipping && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => { onClose?.(); onOpenShipping(); }}
                  className="text-xs font-semibold text-slate-300 hover:text-amber-300 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Open Shipping Tab
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => onClose?.()}
                className="px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  submitting ||
                  loadingData ||
                  (activeTab === 'existing_item' && !selectedItem) ||
                  (activeTab === 'link_sale' && !selectedSale)
                }
                className="px-4 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>
                  {submitting
                    ? 'Saving...'
                    : activeTab === 'existing_item'
                      ? 'Record & Link Sale'
                      : activeTab === 'create_and_record'
                        ? 'Create Item & Record Sale'
                        : 'Link Order to Sale'}
                </span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
}
