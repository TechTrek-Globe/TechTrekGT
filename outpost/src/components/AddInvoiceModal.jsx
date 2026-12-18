import React, { useState, useEffect } from 'react';
import {
  X, Plus, Trash2, Loader2, AlertCircle,
  DollarSign, Truck, Tag, Sparkles
} from 'lucide-react';
import { createInvoice } from '../utils/auctionApi';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  enforceMinShippingCost
} from '../../functions/utils/constants.js';
import { computeItemProration, computePricingFloors } from '../utils/formulaPreview';
import { CatalogSearchDropdown } from './inventory/CatalogSearchDropdown';
import {
  ALL_ITEM_CATEGORIES,
  MEMORABILIA_CATEGORIES,
  GENERAL_CATEGORIES,
  ITEM_CONDITIONS,
  ITEM_TYPE_PROFILES,
  PREP_STATUSES,
  SOURCE_VENDORS,
  isMemorabiliaCategory,
  isPristineAuctionItem,
  normalizeConditionLabel,
  resolveDefaultItemCondition,
  resolveItemType,
  getSmartShippingDefault
} from '../utils/itemCategories';
import { AUTHENTICATORS as CANONICAL_AUTHENTICATORS } from '../utils/certLookup';
import { DynamicItemFields } from './forms/DynamicItemFields';

const CATEGORIES = ALL_ITEM_CATEGORIES;
const AUTHENTICATORS = ['', ...CANONICAL_AUTHENTICATORS.map(a => a.id)];
const STATUSES = ['Available', 'Listed', 'Kept for Self', 'Returned'];
const MEMORABILIA_PROFILES = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group === 'memorabilia');
const RETAIL_PROFILES = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group !== 'memorabilia');

const emptyItem = () => ({
  _key: crypto.randomUUID(),
  item_name: '', category: 'Jersey', item_type: '', sport_genre: '', athlete_person: '',
  authenticator: 'JSA', cert_number: '', unit_price: '',
  item_condition: '', prep_status: 'Ready', storage_location: '', image_url: '',
  framing_status: '', inscription: '', size: '', jersey_style: '', upc: '', weight_oz: '',
  platform: 'eBay', boost_pct: 0, est_shipping_cost: 6.95,
  target_margin_pct: DEFAULT_TARGET_MARGIN_PCT, status: 'Available',
  notes: '', best_listing_window: '',
  _shippingTouched: false,
  _conditionTouched: false,
  _forceMemorabilia: false,
  _itemTypeTouched: false,
  // preview-only (computed client-side)
  _preview: null
});

/**
 * @param {{ open: boolean, platforms: Array, onClose: () => void, onCreated: () => void }} props
 */
export function AddInvoiceModal({ open, isOpen, platforms = [], onClose, onCreated }) {
  const isModalOpen = open !== undefined ? Boolean(open) : Boolean(isOpen);
  const [step, setStep]         = useState(1); // 1=header, 2=items
  const [submitting, setSubmitting] = useState(false);
  const [error, setError]       = useState('');

  // Invoice header fields
  const [invoiceRef,    setInvoiceRef]    = useState('');
  const [description,   setDescription]  = useState('');
  const [sourceVendor,  setSourceVendor] = useState('');
  const [dateAcquired,  setDateAcquired]  = useState('');
  const [discount,      setDiscount]      = useState('');
  const [shipping,      setShipping]      = useState('');
  const [tax,           setTax]           = useState('');
  const [buyersPremium, setBuyersPremium] = useState('');

  // Line items
  const [items, setItems] = useState([emptyItem()]);

  // Default platform (eBay)
  const defaultPlatform = (platforms || []).find(p => p.is_default) || (platforms || [])[0] || { name: 'eBay', fee_pct: DEFAULT_PLATFORM_FEE_PCT, flat_fee: DEFAULT_PLATFORM_FLAT_FEE };

  const reset = () => {
    setStep(1); setError('');
    setInvoiceRef(''); setDescription(''); setSourceVendor(''); setDateAcquired('');
    setDiscount(''); setShipping(''); setTax(''); setBuyersPremium('');
    setItems([emptyItem()]);
  };

  const handleClose = () => { reset(); onClose(); };

  // Recompute previews whenever header or items change
  useEffect(() => {
    const baseTotal = items.reduce((s, it) => s + (parseFloat(it.unit_price) || 0), 0);
    const inv = {
      base_total: baseTotal,
      discount: parseFloat(discount) || 0,
      shipping: parseFloat(shipping) || 0,
      tax: (parseFloat(tax) || 0) + (parseFloat(buyersPremium) || 0)
    };

    setItems(prev => prev.map(it => {
      const price = parseFloat(it.unit_price) || 0;
      if (!price) return { ...it, _preview: null };
      const plat = (platforms || []).find(p => p.name === it.platform) || defaultPlatform;
      const proration = computeItemProration({ unit_price: price }, inv);
      const pricing   = computePricingFloors({
        true_total_cost:   proration.true_total_cost,
        est_shipping_cost: enforceMinShippingCost(
          it.est_shipping_cost,
          getSmartShippingDefault(it.item_type || resolveItemType(it.category, it.item_name), it.category, it.framing_status).est_shipping_cost
        ),
        platform_flat_fee: plat.flat_fee || 0,
        platform_fee_pct:  plat.fee_pct  || 0,
        boost_pct:         parseFloat(it.boost_pct) || 0,
        target_margin_pct: parseFloat(it.target_margin_pct) || 0
      });
      return { ...it, _preview: { ...proration, ...pricing } };
    }));
    }, [discount, shipping, tax, buyersPremium, platforms, items.map(i => `${i._key}:${i.unit_price}:${i.platform}:${i.est_shipping_cost}:${i.boost_pct}:${i.target_margin_pct}`).join('|')]);

  // Auto-populate Pristine Auction default condition ("Like New", or "Authentic Used / Game-Used" if detected) on untouched rows
  useEffect(() => {
    const invCtx = { source_vendor: sourceVendor, invoice_ref: invoiceRef, description };
    if (!isPristineAuctionItem({}, invCtx)) return;
    setItems(prev => prev.map(it => {
      if (it._conditionTouched) return it;
      const resolved = resolveDefaultItemCondition({ ...it, item_condition: '' }, invCtx);
      if (!resolved || it.item_condition === resolved) return it;
      return { ...it, item_condition: resolved };
    }));
  }, [sourceVendor, invoiceRef, description]);

  const addItem = () => {
    const invCtx = { source_vendor: sourceVendor, invoice_ref: invoiceRef, description };
    const defaultCond = isPristineAuctionItem({}, invCtx) ? 'Like New' : '';
    setItems(prev => [...prev, { ...emptyItem(), platform: defaultPlatform.name, item_condition: defaultCond }]);
  };
  const removeItem = (key) => setItems(prev => prev.filter(i => i._key !== key));
  const updateItem = (key, field, val) => setItems(prev => prev.map(i => {
    if (i._key !== key) return i;
    if (field === 'est_shipping_cost') {
      return { ...i, est_shipping_cost: val, _shippingTouched: true };
    }
    if (field === 'item_condition') {
      return { ...i, item_condition: val, _conditionTouched: true };
    }
    if (field === 'item_name' && !i._conditionTouched) {
      const invCtx = { source_vendor: sourceVendor, invoice_ref: invoiceRef, description };
      if (isPristineAuctionItem({}, invCtx)) {
        const autoCond = resolveDefaultItemCondition({ ...i, item_name: val, item_condition: '' }, invCtx);
        return { ...i, item_name: val, item_condition: autoCond || i.item_condition };
      }
    }
    if (field === 'item_type') {
      const resolvedNext = val || resolveItemType(i.category, i.item_name);
      const isMemProfile = Boolean(ITEM_TYPE_PROFILES[resolvedNext]?.isMemorabilia);
      const smartDefaults = getSmartShippingDefault(resolvedNext, i.category, i.framing_status);
      return {
        ...i,
        item_type: val,
        _itemTypeTouched: Boolean(val),
        est_shipping_cost: i._shippingTouched ? i.est_shipping_cost : smartDefaults.est_shipping_cost,
        weight_oz: i.weight_oz === '' ? smartDefaults.weight_oz : i.weight_oz,
        authenticator: isMemProfile && !i.authenticator ? 'JSA' : i.authenticator
      };
    }
    return { ...i, [field]: val };
  }));

  const handleCategoryChange = (key, newCat) => {
    setItems(prev => prev.map(i => {
      if (i._key !== key) return i;
      const isMem = isMemorabiliaCategory(newCat, i.item_name) || i._forceMemorabilia;
      const nextType = i._itemTypeTouched && i.item_type ? i.item_type : resolveItemType(newCat, i.item_name);
      const smartDefaults = getSmartShippingDefault(nextType, newCat, i.framing_status);
      const nextShip = i._shippingTouched ? i.est_shipping_cost : smartDefaults.est_shipping_cost;
      const nextWeight = i.weight_oz === '' ? smartDefaults.weight_oz : i.weight_oz;
      let nextAuth = i.authenticator;
      if (!isMem && !i.athlete_person && !i.cert_number && i.authenticator === 'JSA') {
        nextAuth = '';
      } else if (isMem && !i.authenticator) {
        nextAuth = 'JSA';
      }
      return {
        ...i,
        category: newCat,
        item_type: i._itemTypeTouched ? i.item_type : '',
        est_shipping_cost: nextShip,
        weight_oz: nextWeight,
        authenticator: nextAuth
      };
    }));
  };

  const toggleItemMemorabilia = (key) => {
    setItems(prev => prev.map(i => {
      if (i._key !== key) return i;
      const nextForce = !i._forceMemorabilia;
      let nextAuth = i.authenticator;
      if (!nextForce && !isMemorabiliaCategory(i.category, i.item_name) && !i.athlete_person && !i.cert_number && i.authenticator === 'JSA') {
        nextAuth = '';
      } else if (nextForce && !i.authenticator) {
        nextAuth = 'JSA';
      }
      return { ...i, _forceMemorabilia: nextForce, authenticator: nextAuth };
    }));
  };

  const handleSelectProduct = (key, product) => {
    setItems(prev => prev.map(i => {
      if (i._key !== key) return i;
      
      let updated = { ...i, item_name: product.title };
      
      // Attempt to map eBay catalog category to our local categories
      if (product.category && CATEGORIES.includes(product.category)) {
        updated.category = product.category;
      }
      
      // Auto-populate notes and image_url with ePID and image URL for persistence
      const notesFragments = [];
      if (product.epid) notesFragments.push(`ePID: ${product.epid}`);
      if (product.image) {
        notesFragments.push(`Image: ${product.image}`);
        updated.image_url = product.image;
      }
      if (notesFragments.length > 0) {
        updated.notes = [i.notes, ...notesFragments].filter(Boolean).join(' | ');
      }
      
      return updated;
    }));
  };

  const handleNext = () => {
    if (!invoiceRef.trim()) { setError('Invoice Reference is required.'); return; }
    setError(''); setStep(2);
  };

  const handleSubmit = async () => {
    for (const it of items) {
      if (!it.item_name.trim()) { setError('All items must have a name.'); return; }
      if (!parseFloat(it.unit_price) || parseFloat(it.unit_price) <= 0) {
        setError(`Item "${it.item_name || '(unnamed)'}" needs a valid price.`); return;
      }
    }

    setSubmitting(true); setError('');
    try {
      await createInvoice({
        invoice_ref:   invoiceRef.trim(),
        description:   description.trim() || undefined,
        source_vendor: sourceVendor || undefined,
        date_acquired: dateAcquired || undefined,
        discount:      parseFloat(discount) || 0,
        shipping:      parseFloat(shipping) || 0,
        tax:           parseFloat(tax)      || 0,
        buyers_premium: parseFloat(buyersPremium) || 0,
        items: items.map(it => {
          const plat = (platforms || []).find(p => p.name === it.platform) || defaultPlatform;
          return {
            item_name:         it.item_name.trim(),
            category:          it.category,
            item_type:         it.item_type || resolveItemType(it.category, it.item_name),
            sport_genre:       it.sport_genre || undefined,
            athlete_person:    it.athlete_person || undefined,
            authenticator:     it.authenticator || undefined,
            cert_number:       it.cert_number || undefined,
            item_condition:    it.item_condition ? normalizeConditionLabel(it.item_condition) : undefined,
            prep_status:       it.prep_status || 'Ready',
            framing_status:    it.framing_status || undefined,
            inscription:       it.inscription?.trim() || undefined,
            size:              it.size?.trim() || undefined,
            jersey_style:      it.jersey_style || undefined,
            upc:               it.upc?.trim() || undefined,
            weight_oz:         it.weight_oz !== '' ? parseFloat(it.weight_oz) : undefined,
            storage_location:  it.storage_location?.trim() || undefined,
            image_url:         it.image_url?.trim() || undefined,
            source_vendor:     sourceVendor || undefined,
            unit_price:        parseFloat(it.unit_price),
            platform:          it.platform,
            platform_fee_pct:  plat.fee_pct,
            platform_flat_fee: plat.flat_fee,
            est_shipping_cost: enforceMinShippingCost(
              it.est_shipping_cost,
              getSmartShippingDefault(it.item_type || resolveItemType(it.category, it.item_name), it.category, it.framing_status).est_shipping_cost
            ),
            boost_pct:         parseFloat(it.boost_pct) || 0,
            target_margin_pct: parseFloat(it.target_margin_pct) || 0,
            status:            it.status,
            notes:             it.notes || undefined,
            best_listing_window: it.best_listing_window || undefined
          };
        })
      });
      reset();
      onCreated();
    } catch (e) {
      setError(e.message || 'Failed to create invoice.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isModalOpen) return null;

  const baseTotal = items.reduce((s, it) => s + (parseFloat(it.unit_price) || 0), 0);
  const netLanded = baseTotal - (parseFloat(discount) || 0) + (parseFloat(shipping) || 0) + (parseFloat(tax) || 0) + (parseFloat(buyersPremium) || 0);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/70 backdrop-blur-sm">
      <div className="w-full max-w-3xl glass-card rounded-2xl shadow-2xl flex flex-col max-h-[92dvh] overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 sm:px-6 sm:py-5 border-b border-slate-800/60 flex-shrink-0">
          <div>
            <h2 className="text-base sm:text-lg font-black text-white">
              {step === 1 ? 'New Invoice - Header' : `New Invoice - Line Items (${items.length})`}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {step === 1 ? 'Enter the invoice totals. Proration is computed automatically.' : 'Add each signed item. True cost updates live as you type.'}
            </p>
          </div>
          <button id="modal-close" onClick={handleClose} className="w-9 h-9 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-slate-200 hover:bg-slate-800 transition-all cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step indicator */}
        <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 sm:px-6 sm:py-3 border-b border-slate-800/40 bg-slate-950/30 flex-shrink-0">
          {[{ n: 1, label: 'Invoice Header' }, { n: 2, label: 'Line Items' }].map(({ n, label }) => (
            <div key={n} className="flex items-center gap-2">
              <div className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-black transition-all ${step >= n ? 'bg-amber-500 text-slate-950' : 'bg-slate-800 text-slate-500'}`}>{n}</div>
              <span className={`text-xs font-medium ${step >= n ? 'text-amber-400' : 'text-slate-600'}`}>{label}</span>
              {n < 2 && <div className="w-8 sm:w-12 h-px bg-slate-800 mx-1" />}
            </div>
          ))}
          {baseTotal > 0 && (
            <div className="ml-auto flex items-center gap-3 text-xs text-slate-500">
              <span>Base: <span className="text-slate-300 font-semibold">${baseTotal.toFixed(2)}</span></span>
              <span>Landed: <span className="text-amber-400 font-semibold">${netLanded.toFixed(2)}</span></span>
            </div>
          )}
        </div>

        {/* Error */}
        {error && (
          <div className="mx-4 sm:mx-6 mt-4 p-3 rounded-xl bg-red-950/40 border border-red-800/40 text-red-400 text-xs flex gap-2 flex-shrink-0">
            <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />{error}
          </div>
        )}

        {/* Step 1: Invoice Header */}
        {step === 1 && (
          <div className="p-4 sm:p-6 space-y-5 overflow-y-auto flex-1">
            <div className="grid grid-cols-2 gap-4">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Invoice Reference *</label>
                <div className="relative">
                  <Tag className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500" />
                  <input id="inv-ref" type="text" className="input-field pl-9 text-sm" placeholder="e.g. 4809173" value={invoiceRef} onChange={e => setInvoiceRef(e.target.value)} />
                </div>
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Date Acquired</label>
                <input id="inv-date" type="date" className="input-field text-sm" value={dateAcquired} onChange={e => setDateAcquired(e.target.value)} />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Source Vendor / Auction House</label>
                <select id="inv-source" className="input-field text-sm" value={sourceVendor} onChange={e => setSourceVendor(e.target.value)}>
                  <option value="">-- Select Source (optional) --</option>
                  {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
                </select>
              </div>
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">Description (optional)</label>
                <input id="inv-desc" type="text" className="input-field text-sm" placeholder="Lot description, batch note..." value={description} onChange={e => setDescription(e.target.value)} />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              {[
                { id: 'inv-discount', label: 'Total Discount ($)', val: discount, set: setDiscount, Icon: Tag, hint: 'e.g. 45.00' },
                { id: 'inv-shipping', label: 'Total Shipping ($)', val: shipping, set: setShipping, Icon: Truck, hint: 'e.g. 25.77' },
                { id: 'inv-tax',      label: 'Total Tax ($)',      val: tax,      set: setTax,      Icon: DollarSign, hint: 'e.g. 13.01' },
                { id: 'inv-bp',       label: "Buyer's Premium ($)", val: buyersPremium, set: setBuyersPremium, Icon: DollarSign, hint: 'e.g. 18.00' },
              ].map(({ id, label, val, set, Icon, hint }) => (
                <div key={id}>
                  <label className="block text-xs font-semibold text-slate-400 mb-1.5">{label}</label>
                  <div className="relative">
                    <Icon className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500 pointer-events-none" />
                    <input id={id} type="number" step="0.01" min="0" className="input-field pl-9 text-sm" placeholder={hint} value={val} onChange={e => set(e.target.value)} />
                  </div>
                </div>
              ))}
            </div>

            <div className="bg-slate-950/50 rounded-xl p-4 border border-slate-800/40">
              <p className="text-xs font-semibold text-slate-400 mb-2">Proration Formula Preview</p>
              <p className="text-xs text-slate-500 font-mono leading-relaxed">
                Weight = Item Price / Base Total<br />
                True Cost = Price − (Weight × Discount) + (Weight × Shipping) + (Weight × Tax)
              </p>
            </div>

            <div className="flex justify-end gap-3 pt-1">
              <button id="inv-cancel" type="button" className="px-5 py-2.5 rounded-xl text-sm text-slate-400 hover:text-slate-200 border border-slate-700 hover:border-slate-600 transition-all" onClick={handleClose}>Cancel</button>
              <button id="inv-next" type="button" className="px-6 py-2.5 rounded-xl text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 transition-all" onClick={handleNext}>Next: Add Items →</button>
            </div>
          </div>
        )}

        {/* Step 2: Line Items */}
        {step === 2 && (
          <div className="p-6">
            <div className="space-y-4 max-h-[60vh] overflow-y-auto pr-1">
              {items.map((it, idx) => {
                const effectiveItemType = it.item_type || resolveItemType(it.category, it.item_name);
                const showMemFields = Boolean(ITEM_TYPE_PROFILES[effectiveItemType]?.isMemorabilia) || isMemorabiliaCategory(it.category, it.item_name) || it._forceMemorabilia || Boolean(it.athlete_person || it.cert_number);
                return (
                <div key={it._key} className="glass-card-light rounded-xl p-4 relative hover-border-amber">
                  <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-black text-amber-400/70">Item {idx + 1}</span>
                      {!isMemorabiliaCategory(it.category, it.item_name) && (
                        <button
                          type="button"
                          onClick={() => toggleItemMemorabilia(it._key)}
                          className={`px-2 py-0.5 rounded text-[10px] font-semibold border transition-colors cursor-pointer ${
                            it._forceMemorabilia
                              ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                              : 'bg-slate-900/70 text-slate-400 border-slate-700 hover:text-amber-300'
                          }`}
                        >
                          {it._forceMemorabilia ? 'Memorabilia / COA On' : 'Signed / COA?'}
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {it._preview && (
                        <span className="text-xs text-slate-400">
                          True Cost: <span className="text-amber-400 font-semibold">${it._preview.true_total_cost.toFixed(2)}</span>
                          {' · '}Min Sell: <span className="text-emerald-400 font-semibold">${it._preview.min_sell_price.toFixed(2)}</span>
                        </span>
                      )}
                      {items.length > 1 && (
                        <button onClick={() => removeItem(it._key)} className="w-6 h-6 rounded-lg flex items-center justify-center text-slate-600 hover:text-red-400 hover:bg-red-900/20 transition-all">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="mb-4 bg-slate-900/50 p-3 rounded-xl border border-amber-500/20">
                    <div className="flex items-center gap-1.5 mb-2">
                      <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                      <span className="text-[10px] font-bold text-amber-400 uppercase tracking-wider">Smart Auto-Fill</span>
                    </div>
                    <CatalogSearchDropdown onSelectProduct={(product) => handleSelectProduct(it._key, product)} />
                  </div>

                  <div className="grid grid-cols-12 gap-3">
                    {/* Item Name - full width */}
                    <div className="col-span-12">
                      <input
                        id={`item-name-${idx}`}
                        type="text"
                        className="input-field text-sm"
                        placeholder="Item name (e.g. Shawn Kemp Signed Jersey JSA)"
                        value={it.item_name}
                        onChange={e => updateItem(it._key, 'item_name', e.target.value)}
                      />
                    </div>

                    {/* Category */}
                    <div className="col-span-12 sm:col-span-4">
                      <select id={`item-cat-${idx}`} className="input-field text-sm" value={it.category} onChange={e => handleCategoryChange(it._key, e.target.value)}>
                        <optgroup label="Memorabilia &amp; Collectibles">
                          {MEMORABILIA_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                        </optgroup>
                        <optgroup label="General &amp; Retail">
                          {GENERAL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                        </optgroup>
                      </select>
                    </div>

                    {/* Item Profile Override */}
                    <div className="col-span-12 sm:col-span-4">
                      <select
                        id={`item-type-${idx}`}
                        className="input-field text-sm"
                        value={it.item_type || ''}
                        onChange={e => updateItem(it._key, 'item_type', e.target.value)}
                        title="Schema profile (auto-matched from category unless overridden)"
                      >
                        <option value="">
                          Auto Profile ({ITEM_TYPE_PROFILES[resolveItemType(it.category, it.item_name)]?.label || 'General'})
                        </option>
                        <optgroup label="Memorabilia &amp; Collectibles">
                          {MEMORABILIA_PROFILES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                        </optgroup>
                        <optgroup label="Retail &amp; Amazon">
                          {RETAIL_PROFILES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
                        </optgroup>
                      </select>
                    </div>

                    {/* Unit Price */}
                    <div className="col-span-12 sm:col-span-4">
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm font-bold pointer-events-none">$</span>
                        <input
                          id={`item-price-${idx}`}
                          type="number" step="0.01" min="0"
                          className="input-field text-sm pl-8"
                          placeholder="Unit price"
                          value={it.unit_price}
                          onChange={e => updateItem(it._key, 'unit_price', e.target.value)}
                        />
                      </div>
                    </div>

                    {/* Storage Bin */}
                    <div className="col-span-12 sm:col-span-4">
                      <input
                        id={`item-bin-${idx}`}
                        type="text"
                        className="input-field text-sm font-mono"
                        placeholder="Storage Bin (e.g. Bin A3)"
                        value={it.storage_location}
                        onChange={e => updateItem(it._key, 'storage_location', e.target.value)}
                      />
                    </div>

                    {showMemFields && (
                      <>
                        {/* Authenticator */}
                        <div className="col-span-12 sm:col-span-6">
                          <select id={`item-auth-${idx}`} className="input-field text-sm" value={it.authenticator} onChange={e => updateItem(it._key, 'authenticator', e.target.value)}>
                            {AUTHENTICATORS.map(a => (
                              <option key={a || 'raw'} value={a}>{a || '-- Raw / Unauthenticated --'}</option>
                            ))}
                          </select>
                        </div>

                        {/* Cert # */}
                        <div className="col-span-12 sm:col-span-6">
                          <input
                            id={`item-cert-${idx}`}
                            type="text"
                            className="input-field text-sm font-mono"
                            placeholder="COA / Cert # (e.g. WIT384919)"
                            value={it.cert_number}
                            onChange={e => updateItem(it._key, 'cert_number', e.target.value)}
                          />
                        </div>

                        {/* Athlete */}
                        <div className="col-span-12 sm:col-span-6">
                          <input id={`item-athlete-${idx}`} type="text" className="input-field text-sm" placeholder="Athlete / Person" value={it.athlete_person} onChange={e => updateItem(it._key, 'athlete_person', e.target.value)} />
                        </div>

                        {/* Sport/Genre */}
                        <div className="col-span-12 sm:col-span-6">
                          <input id={`item-sport-${idx}`} type="text" className="input-field text-sm" placeholder="Sport / Genre (e.g. Basketball, Movie)" value={it.sport_genre} onChange={e => updateItem(it._key, 'sport_genre', e.target.value)} />
                        </div>
                      </>
                    )}

                    {/* Platform */}
                    <div className="col-span-12 sm:col-span-4">
                      <select id={`item-plat-${idx}`} className="input-field text-sm" value={it.platform} onChange={e => updateItem(it._key, 'platform', e.target.value)}>
                        {platforms.map(p => <option key={p.id || p.name} value={p.name}>{p.name}</option>)}
                      </select>
                    </div>

                    {/* Est Shipping */}
                    <div className="col-span-12 sm:col-span-4">
                      <div className="relative">
                        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm font-bold pointer-events-none">$</span>
                        <input
                          id={`item-ship-${idx}`}
                          type="number"
                          step="0.01"
                          min="6.95"
                          className="input-field text-sm pl-8"
                          placeholder="6.95"
                          value={it.est_shipping_cost}
                          onChange={e => updateItem(it._key, 'est_shipping_cost', e.target.value)}
                          onBlur={e => {
                            const clamped = enforceMinShippingCost(
                              e.target.value,
                              getSmartShippingDefault(it.item_type || resolveItemType(it.category, it.item_name), it.category, it.framing_status).est_shipping_cost
                            );
                            if (String(it.est_shipping_cost) !== clamped.toFixed(2)) {
                              updateItem(it._key, 'est_shipping_cost', clamped.toFixed(2));
                            }
                          }}
                        />
                      </div>
                    </div>

                    {/* Target Margin % */}
                    <div className="col-span-12 sm:col-span-4">
                      <div className="relative">
                        <input id={`item-margin-${idx}`} type="number" step="1" min="0" max="999" className="input-field text-sm pr-8" placeholder="Margin %" value={Math.round((parseFloat(it.target_margin_pct) || 0) * 100)} onChange={e => updateItem(it._key, 'target_margin_pct', (parseFloat(e.target.value) || 0) / 100)} />
                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 text-sm font-bold pointer-events-none">%</span>
                      </div>
                    </div>

                    {/* Status */}
                    <div className="col-span-12 sm:col-span-4">
                      <select id={`item-status-${idx}`} className="input-field text-sm" value={it.status} onChange={e => updateItem(it._key, 'status', e.target.value)}>
                        {STATUSES.map(s => <option key={s}>{s}</option>)}
                      </select>
                    </div>

                    {/* Condition */}
                    <div className="col-span-12 sm:col-span-4 space-y-1">
                      <select id={`item-cond-${idx}`} className="input-field text-sm" value={it.item_condition} onChange={e => updateItem(it._key, 'item_condition', e.target.value)}>
                        <option value="">Condition (optional)</option>
                        {ITEM_CONDITIONS.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                      {showMemFields && (
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer select-none pl-0.5">
                          <input
                            type="checkbox"
                            checked={it.item_condition === 'Authentic Used / Game-Used'}
                            onChange={() => updateItem(
                              it._key,
                              'item_condition',
                              it.item_condition === 'Authentic Used / Game-Used' ? 'Like New' : 'Authentic Used / Game-Used'
                            )}
                            className="rounded border-slate-700 bg-slate-900 text-amber-400 focus:ring-amber-500"
                          />
                          <span>Authentic Used (game/stage used)</span>
                        </label>
                      )}
                    </div>

                    {/* Prep Status */}
                    <div className="col-span-12 sm:col-span-4">
                      <select id={`item-prep-${idx}`} className="input-field text-sm" value={it.prep_status} onChange={e => updateItem(it._key, 'prep_status', e.target.value)}>
                        {PREP_STATUSES.map(p => <option key={p} value={p}>Prep: {p}</option>)}
                      </select>
                    </div>

                    {/* Schema-driven intake fields */}
                    <DynamicItemFields
                      mode="intake"
                      itemType={effectiveItemType}
                      values={it}
                      onChange={(field, val) => updateItem(it._key, field, val)}
                      excludeKeys={['team_or_band']}
                    />

                    {/* Notes */}
                    <div className="col-span-12">
                      <input id={`item-notes-${idx}`} type="text" className="input-field text-sm" placeholder="Notes / Best listing window" value={it.notes} onChange={e => updateItem(it._key, 'notes', e.target.value)} />
                    </div>
                  </div>
                </div>
                );
              })}
            </div>

            {/* Add item + submit */}
            <div className="flex flex-wrap items-center justify-between gap-3 mt-5 pt-4 border-t border-slate-800/40">
              <button id="add-item-btn" type="button" onClick={addItem} className="flex items-center gap-2 text-xs font-semibold text-amber-400 hover:text-amber-300 transition-colors">
                <Plus className="w-4 h-4" /> Add Another Item
              </button>
              <div className="flex items-center gap-3">
                <button id="step2-back" type="button" onClick={() => setStep(1)} className="px-4 py-2 rounded-xl text-sm text-slate-400 hover:text-slate-200 border border-slate-700 transition-all">← Back</button>
                <button id="create-invoice-submit" type="button" onClick={handleSubmit} disabled={submitting} className="btn-primary w-auto px-6 py-2.5 text-sm">
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : `Create Invoice (${items.length} item${items.length !== 1 ? 's' : ''})`}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
