import React, { useState, useEffect } from 'react';
import {
  X, ShoppingCart, Link, DollarSign, Loader2, AlertCircle, CheckCircle2, Search, ExternalLink, PackageCheck,
  Sparkles, ClipboardPaste
} from 'lucide-react';
import { createInvoice, fetchAmazonProduct } from '../utils/auctionApi';
import {
  DEFAULT_PLATFORM_FEE_PCT,
  DEFAULT_PLATFORM_FLAT_FEE,
  DEFAULT_TARGET_MARGIN_PCT,
  enforceMinShippingCost
} from '../../functions/utils/constants.js';
import { parseAmazonProductContent } from '../utils/amazonParser';
import {
  ALL_ITEM_CATEGORIES,
  MEMORABILIA_CATEGORIES,
  GENERAL_CATEGORIES,
  ITEM_CONDITIONS,
  ITEM_TYPE_PROFILES,
  normalizeConditionLabel,
  resolveItemType
} from '../utils/itemCategories';
import { getCategoryShippingDefault } from '../utils/listingReadiness';
import { DynamicItemFields } from './forms/DynamicItemFields';

const MEMORABILIA_PROFILES = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group === 'memorabilia');
const RETAIL_PROFILES = Object.values(ITEM_TYPE_PROFILES).filter(p => p.group !== 'memorabilia');

/**
 * Extracts Order ID or ASIN from an input string or Amazon URL.
 */
function parseAmazonInput(input) {
  if (!input) return { asin: '', orderId: '' };
  const trimmed = input.trim();

  // Extract Order ID (e.g. 111-2212343-5265805)
  const orderMatch = trimmed.match(/\b(\d{3}-\d{7}-\d{7})\b/);
  const orderId = orderMatch ? orderMatch[1] : '';

  // Extract ASIN (10 alphanumeric chars)
  let asin = '';
  const asinMatch = trimmed.match(/\/(?:dp|gp\/product|asin)\/([A-Z0-9]{10})/i)
    || trimmed.match(/[?&]pd_rd_i=([A-Z0-9]{10})/i)
    || trimmed.match(/[?&]asin=([A-Z0-9]{10})/i);

  if (asinMatch) {
    asin = asinMatch[1].toUpperCase();
  } else if (/^[A-Z0-9]{10}$/i.test(trimmed)) {
    asin = trimmed.toUpperCase();
  }

  return { asin, orderId };
}

function buildAmazonUrl(asin, orderId) {
  if (orderId) return `https://www.amazon.com/gp/your-account/order-details?orderID=${orderId}`;
  if (asin) return `https://www.amazon.com/dp/${asin}`;
  return '';
}

export function AmazonItemModal({ isOpen, platforms = [], onClose, onCreated }) {
  const [asinInput, setAsinInput]     = useState('');
  const [asin, setAsin]               = useState('');
  const [orderId, setOrderId]         = useState('');
  const [itemName, setItemName]       = useState('');
  const [category, setCategory]       = useState('Electronics');
  const [unitPrice, setUnitPrice]     = useState('');
  const [notes, setNotes]             = useState('');
  const [imageUrl, setImageUrl]       = useState('');
  const [isVineItem, setIsVineItem]   = useState(false);
  const [etv, setEtv]                 = useState('');
  const [taxCost, setTaxCost]         = useState('');
  const [itemCondition, setItemCondition] = useState('New / Unopened');
  const [brand, setBrand]             = useState('');
  const [model, setModel]             = useState('');
  const [storageLocation, setStorageLocation] = useState('');
  const [estShippingCost, setEstShippingCost] = useState('6.95');
  const [shippingTouched, setShippingTouched] = useState(false);
  
  const [fetching, setFetching]       = useState(false);
  const [submitting, setSubmitting]   = useState(false);
  const [fetchMsg, setFetchMsg]       = useState('');
  const [error, setError]             = useState('');
  const [success, setSuccess]         = useState(false);
  const [showSmartPaste, setShowSmartPaste] = useState(false);
  const [smartPasteText, setSmartPasteText] = useState('');
  const [upc, setUpc] = useState('');
  const [weightOz, setWeightOz] = useState('');
  const [size, setSize] = useState('');
  const [itemType, setItemType] = useState('');

  const defaultPlatform = (platforms || []).find(p => p.is_default)
    || (platforms || [])[0]
    || { name: 'eBay', fee_pct: DEFAULT_PLATFORM_FEE_PCT, flat_fee: DEFAULT_PLATFORM_FLAT_FEE };

  // Parse ASIN & Order ID whenever input changes
  useEffect(() => {
    const { asin: parsedAsin, orderId: parsedOrderId } = parseAmazonInput(asinInput);
    setAsin(parsedAsin);
    setOrderId(parsedOrderId);
  }, [asinInput]);

  const reset = () => {
    setAsinInput(''); setAsin(''); setOrderId(''); setItemName('');
    setCategory('Electronics'); setUnitPrice(''); setNotes(''); setImageUrl('');
    setIsVineItem(false); setEtv(''); setTaxCost('');
    setItemCondition('New / Unopened'); setBrand(''); setModel('');
    setStorageLocation(''); setEstShippingCost('6.95'); setShippingTouched(false);
    setUpc(''); setWeightOz(''); setSize(''); setItemType('');
    setFetching(false); setError(''); setFetchMsg(''); setSuccess(false);
    setShowSmartPaste(false); setSmartPasteText('');
  };

  const handleClose = () => { reset(); onClose(); };

  const nameInputRef = React.useRef(null);

  // Handle Client-Side Smart Paste Extraction
  const handleExtractSmartPaste = (customText) => {
    const textToProcess = (customText !== undefined ? customText : smartPasteText).trim();
    if (!textToProcess) {
      setError('Please paste text or HTML from the Amazon product page first.');
      return;
    }

    const parsed = parseAmazonProductContent(textToProcess);
    let populatedCount = 0;
    if (parsed.title) { setItemName(parsed.title); populatedCount++; }
    if (parsed.price) { setUnitPrice(String(parsed.price)); populatedCount++; }
    if (parsed.image) { setImageUrl(parsed.image); populatedCount++; }
    if (parsed.brand) {
      setBrand(prev => prev || parsed.brand);
      if (!notes.includes(parsed.brand)) {
        setNotes(prev => prev ? `Brand: ${parsed.brand} | ${prev}` : `Brand: ${parsed.brand}`);
      }
      populatedCount++;
    }

    if (populatedCount > 0) {
      setFetchMsg(`Smart Paste extracted ${populatedCount} item fields successfully!`);
      setError('');
      setSmartPasteText('');
      setShowSmartPaste(false);
    } else {
      setError('Could not auto-detect standard Amazon patterns. Please enter fields manually.');
    }
  };

  // Search / Fetch Info from backend endpoint
  const handleFetchInfo = async () => {
    if (!asinInput.trim()) {
      setError('Please paste an Amazon URL, Order URL, ASIN, or Order ID first.');
      return;
    }

    setError('');
    setFetching(true);
    setFetchMsg('Fetching product metadata...');

    try {
      const data = await fetchAmazonProduct(asinInput.trim());

      if (data.error === 'AMAZON_BLOCKED' || data.success === false) {
        if (data.asin && !asin) setAsin(data.asin);
        if (data.orderId && !orderId) setOrderId(data.orderId);
        setFetchMsg('');
        setShowSmartPaste(true);
        setError(data.message || data.error || 'Automated lookup challenged by Amazon bot protection. Use Smart Paste below.');
        setTimeout(() => nameInputRef.current?.focus(), 100);
        return;
      }

      if (data.asin && !asin) setAsin(data.asin);
      if (data.orderId && !orderId) setOrderId(data.orderId);

      if (data.title) setItemName(data.title);
      if (data.price) setUnitPrice(String(data.price));
      if (data.image) setImageUrl(data.image);

      if (data.title) {
        setFetchMsg('Product title & info populated from Amazon!');
      } else if (data.orderId) {
        setFetchMsg(`Order #${data.orderId} linked! (Order pages require Amazon login, so enter Product Name below).`);
        setTimeout(() => nameInputRef.current?.focus(), 100);
      } else if (data.asin) {
        setFetchMsg(`ASIN ${data.asin} linked! Enter item name below or paste product link.`);
        setTimeout(() => nameInputRef.current?.focus(), 100);
      } else {
        setFetchMsg('Parsed URL. Please enter product details below.');
        setTimeout(() => nameInputRef.current?.focus(), 100);
      }
    } catch (err) {
      console.error(err);
      setFetchMsg('');
      setShowSmartPaste(true);
      setError(err.message || 'Could not auto-fetch metadata. Use Smart Paste below.');
      setTimeout(() => nameInputRef.current?.focus(), 100);
    } finally {
      setFetching(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!asin && !orderId) {
      setError('Enter a valid Amazon URL, Order ID, or ASIN.');
      return;
    }
    if (!itemName.trim()) { setError('Product name is required.'); return; }
    const price = parseFloat(unitPrice);
    if (isNaN(price) || price < 0) { setError('Enter a valid purchase price (enter 0.00 for Vine $0 ETV items).'); return; }

    setSubmitting(true);
    try {
      const today = new Date().toISOString().split('T')[0];
      const invoiceRef = orderId
        ? `AMAZON-ORDER-${orderId}`
        : `AMAZON-${asin}-${today}`;

      const noteParts = [];
      if (orderId) noteParts.push(`Order ID: ${orderId}`);
      if (asin) noteParts.push(`ASIN: ${asin}`);
      if (imageUrl) noteParts.push(`Image: ${imageUrl}`);
      if (notes.trim()) noteParts.push(notes.trim());

      const parsedEtv = etv !== '' ? parseFloat(etv) : null;
      const parsedTaxCost = taxCost !== '' ? parseFloat(taxCost) : null;
      if (isVineItem && parsedEtv != null && (isNaN(parsedEtv) || parsedEtv < 0)) {
        setError('Enter a valid non-negative ETV.');
        return;
      }
      if (isVineItem && parsedTaxCost != null && (isNaN(parsedTaxCost) || parsedTaxCost < 0)) {
        setError('Enter a valid non-negative Vine Tax Cost.');
        return;
      }

      const structuredAttrs = {};
      if (asin) structuredAttrs.asin = asin;
      if (orderId) structuredAttrs.order_id = orderId;
      if (imageUrl) structuredAttrs.image_url = imageUrl;
      if (brand.trim()) structuredAttrs.brand = brand.trim();
      if (model.trim()) structuredAttrs.model = model.trim();
      if (upc.trim()) structuredAttrs.upc = upc.trim();
      if (size.trim()) structuredAttrs.size = size.trim();
      if (weightOz !== '' && Number.isFinite(parseFloat(weightOz))) structuredAttrs.weight_oz = parseFloat(weightOz);
      const effectiveItemType = itemType || resolveItemType(category, itemName, isVineItem);
      const normalizedCondition = itemCondition ? normalizeConditionLabel(itemCondition) : undefined;
      if (isVineItem) {
        structuredAttrs.is_vinescout = true;
        if (parsedEtv != null) structuredAttrs.etv = parsedEtv;
        if (parsedTaxCost != null) structuredAttrs.tax_cost = parsedTaxCost;
      }

      await createInvoice({
        invoice_ref: invoiceRef,
        description: orderId ? `Amazon Order ${orderId}` : `Amazon import - ASIN ${asin}`,
        source_vendor: isVineItem ? 'Amazon Vine' : 'Amazon',
        date_acquired: today,
        discount: 0,
        shipping: 0,
        tax: 0,
        items: [{
          item_name: itemName.trim(),
          category,
          item_type: effectiveItemType,
          athlete_person: '',
          authenticator: '',
          cert_number: '',
          item_condition: normalizedCondition,
          storage_location: storageLocation.trim() || undefined,
          source_vendor: isVineItem ? 'Amazon Vine' : 'Amazon',
          asin: asin || undefined,
          order_id: orderId || undefined,
          image_url: imageUrl || undefined,
          is_vinescout: isVineItem,
          etv: isVineItem && parsedEtv != null ? parsedEtv : undefined,
          tax_cost: isVineItem && parsedTaxCost != null ? parsedTaxCost : undefined,
          brand: brand.trim() || undefined,
          model: model.trim() || undefined,
          size: size.trim() || undefined,
          upc: upc.trim() || undefined,
          weight_oz: weightOz !== '' ? parseFloat(weightOz) : undefined,
          attributes: Object.keys(structuredAttrs).length > 0 ? structuredAttrs : undefined,
          unit_price: price,
          platform: defaultPlatform.name,
          platform_fee_pct: defaultPlatform.fee_pct || 0,
          platform_flat_fee: defaultPlatform.flat_fee || 0,
          est_shipping_cost: enforceMinShippingCost(estShippingCost, getCategoryShippingDefault(category)),
          boost_pct: 0,
          target_margin_pct: DEFAULT_TARGET_MARGIN_PCT,
          status: 'Available',
          notes: noteParts.join(' | ') || 'Imported from Amazon',
          best_listing_window: ''
        }]
      });

      setSuccess(true);
      if (onCreated) onCreated();
      setTimeout(() => { reset(); onClose(); }, 1800);
    } catch (err) {
      setError(err.message || 'Failed to add item. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/70 backdrop-blur-sm">
      <div className="w-full max-w-lg max-h-[92dvh] flex flex-col glass-card rounded-2xl border border-slate-700/80 shadow-2xl overflow-hidden animate-in fade-in-0 zoom-in-95">

        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 sm:px-6 sm:py-4 border-b border-slate-700/60 bg-gradient-to-r from-orange-950/60 to-slate-900/60 flex-shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-orange-500/20 border border-orange-500/30 flex items-center justify-center">
              <ShoppingCart className="w-4.5 h-4.5 text-orange-400" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">Add Amazon Item</h2>
              <p className="text-[11px] text-slate-400">Paste Product URL, Order URL, ASIN, or Order ID</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="w-9 h-9 sm:w-8 sm:h-8 rounded-lg flex items-center justify-center text-slate-400 hover:text-white hover:bg-slate-700/60 transition-all cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="px-4 py-4 sm:px-6 sm:py-5 space-y-4 flex-1 overflow-y-auto min-h-0">

          {/* URL / ASIN / Order ID input + Search Button */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">
                Amazon Product URL, Order Link, ASIN, or Order #
              </label>
              <button
                type="button"
                onClick={() => setShowSmartPaste(!showSmartPaste)}
                className={`text-[11px] font-semibold px-2 py-0.5 rounded flex items-center gap-1 border transition-colors ${
                  showSmartPaste
                    ? 'bg-blue-500/20 text-blue-300 border-blue-500/30'
                    : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
                }`}
              >
                <ClipboardPaste className="w-3 h-3" />
                <span>{showSmartPaste ? 'Hide Smart Paste' : 'Smart Paste'}</span>
              </button>
            </div>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Link className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 pointer-events-none" />
                <input
                  autoFocus
                  type="text"
                  className="input-field !pl-10 text-sm"
                  placeholder="https://amazon.com/dp/... or order-details?orderID=111-..."
                  value={asinInput}
                  onChange={e => setAsinInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey && !itemName) {
                      e.preventDefault();
                      handleFetchInfo();
                    }
                  }}
                />
              </div>
              <button
                type="button"
                onClick={handleFetchInfo}
                disabled={fetching || !asinInput.trim()}
                className="px-4 py-2.5 rounded-xl bg-orange-500 hover:bg-orange-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 shadow-lg shadow-orange-500/20 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
                title="Search and auto-fetch product information"
              >
                {fetching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5 stroke-[2.5]" />}
                <span>{fetching ? 'Searching...' : 'Search'}</span>
              </button>
            </div>

            {/* Parsing badges */}
            <div className="flex items-center flex-wrap gap-2 mt-2">
              {orderId && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-500/30 text-[11px] font-mono text-amber-300">
                  <PackageCheck className="w-3 h-3 text-amber-400" /> Order #: {orderId}
                </span>
              )}
              {asin && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-mono text-emerald-300">
                  <CheckCircle2 className="w-3 h-3 text-emerald-400" /> ASIN: {asin}
                </span>
              )}
              {(asin || orderId) && (
                <a
                  href={buildAmazonUrl(asin, orderId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-[11px] text-blue-400 hover:underline flex items-center gap-1 ml-auto"
                >
                  View on Amazon <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>

            {/* Smart Paste Drawer */}
            {showSmartPaste && (
              <div className="p-3 rounded-xl bg-slate-900/90 border border-blue-900/40 space-y-2 mt-2.5 animate-in fade-in-0 duration-150">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-blue-300 flex items-center gap-1">
                    <ClipboardPaste className="w-3.5 h-3.5 text-blue-400" />
                    1-Click Smart Paste (Bypasses Bot Checks)
                  </span>
                  <span className="text-[10px] text-slate-400">
                    Paste text or HTML copied from Amazon
                  </span>
                </div>
                <textarea
                  rows={3}
                  value={smartPasteText}
                  onChange={e => setSmartPasteText(e.target.value)}
                  placeholder="Paste product details or page HTML from Amazon..."
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-blue-500 font-mono"
                />
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => handleExtractSmartPaste()}
                    disabled={!smartPasteText.trim()}
                    className="px-3 py-1.5 rounded-lg text-xs font-bold text-slate-950 bg-blue-400 hover:bg-blue-300 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Extract Details</span>
                  </button>
                </div>
              </div>
            )}

            {fetchMsg && (
              <p className="text-[11px] text-emerald-400 mt-1.5 flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3" /> {fetchMsg}
              </p>
            )}
          </div>

          {/* Fetched Product Image Preview */}
          {imageUrl && (
            <div className="flex items-center gap-3 p-2.5 rounded-xl bg-slate-800/40 border border-slate-700/40">
              <img src={imageUrl} alt="Product" className="w-12 h-12 object-contain rounded-lg bg-white p-1 flex-shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-slate-200 truncate">{itemName || 'Fetched Product'}</p>
                <p className="text-[10px] text-emerald-400 font-mono mt-0.5">{unitPrice ? `$${Number(unitPrice).toFixed(2)}` : 'Price extracted'}</p>
              </div>
            </div>
          )}

          {/* Product Name */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
              Product Name <span className="text-red-400">*</span>
            </label>
            <input
              ref={nameInputRef}
              type="text"
              className="input-field text-sm"
              placeholder="e.g. LEGO Star Wars Millennium Falcon"
              value={itemName}
              onChange={e => setItemName(e.target.value)}
              required
            />
          </div>

          {/* Category + Purchase Price */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Category
              </label>
              <select
                className="input-field text-sm"
                value={category}
                onChange={e => {
                  const nextCat = e.target.value;
                  setCategory(nextCat);
                  if (!shippingTouched) {
                    setEstShippingCost(getCategoryShippingDefault(nextCat).toFixed(2));
                  }
                }}
              >
                <optgroup label="General &amp; Retail">
                  {GENERAL_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
                <optgroup label="Memorabilia &amp; Collectibles">
                  {MEMORABILIA_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </optgroup>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Purchase Price (True Cost) <span className="text-red-400">*</span>
              </label>
              <div className="relative">
                <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500 pointer-events-none" />
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className="input-field pl-9 text-sm"
                  placeholder="0.00"
                  value={unitPrice}
                  onChange={e => setUnitPrice(e.target.value)}
                  required
                />
              </div>
            </div>
          </div>

          {/* Item Profile Override */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
              Item Profile (Schema) <span className="text-slate-600 font-normal normal-case">(optional override)</span>
            </label>
            <select
              className="input-field text-sm"
              value={itemType}
              onChange={e => setItemType(e.target.value)}
            >
              <option value="">
                Auto-match ({ITEM_TYPE_PROFILES[resolveItemType(category, itemName, isVineItem)]?.label || 'Amazon / Vine Retail'})
              </option>
              <optgroup label="Retail, Consumer &amp; Amazon / Vine">
                {RETAIL_PROFILES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              </optgroup>
              <optgroup label="Memorabilia &amp; Collectibles">
                {MEMORABILIA_PROFILES.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
              </optgroup>
            </select>
          </div>

          {/* Condition, Est. Shipping, Storage Bin */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Condition
              </label>
              <select
                className="input-field text-sm"
                value={itemCondition}
                onChange={e => setItemCondition(e.target.value)}
              >
                <option value="">-- Optional --</option>
                {ITEM_CONDITIONS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Est. Outbound Ship ($)
              </label>
              <div className="relative">
                <DollarSign className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-500 pointer-events-none" />
                <input
                  type="number"
                  step="0.01"
                  min="6.95"
                  placeholder="6.95"
                  className="input-field pl-8 text-sm font-mono"
                  value={estShippingCost}
                  onChange={e => {
                    setShippingTouched(true);
                    setEstShippingCost(e.target.value);
                  }}
                  onBlur={() => {
                    const clamped = enforceMinShippingCost(estShippingCost, getCategoryShippingDefault(category)).toFixed(2);
                    if (clamped !== String(estShippingCost)) setEstShippingCost(clamped);
                  }}
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Storage Bin
              </label>
              <input
                type="text"
                className="input-field text-sm font-mono"
                placeholder="e.g. Shelf B2"
                value={storageLocation}
                onChange={e => setStorageLocation(e.target.value)}
              />
            </div>
          </div>

          {/* Brand & Model */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Brand <span className="text-slate-600 font-normal normal-case">(optional)</span>
              </label>
              <input
                type="text"
                className="input-field text-sm"
                placeholder="e.g. Sony, Anker"
                value={brand}
                onChange={e => setBrand(e.target.value)}
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
                Model / Part # <span className="text-slate-600 font-normal normal-case">(optional)</span>
              </label>
              <input
                type="text"
                className="input-field text-sm font-mono"
                placeholder="e.g. WH-1000XM5"
                value={model}
                onChange={e => setModel(e.target.value)}
              />
            </div>
          </div>

          <DynamicItemFields
            mode="intake"
            itemType={itemType || resolveItemType(category, itemName, isVineItem)}
            values={{ upc, weight_oz: weightOz, size }}
            onChange={(key, val) => {
              if (key === 'upc') setUpc(val);
              else if (key === 'weight_oz') setWeightOz(val);
              else if (key === 'size') setSize(val);
            }}
            excludeKeys={['framing_status', 'inscription', 'team_or_band']}
          />

          {/* Amazon Vine ($0 / ETV / Tax Cost) Toggle */}
          <div className="p-3 rounded-xl bg-teal-950/25 border border-teal-500/25 space-y-2.5">
            <label className="flex items-center justify-between cursor-pointer">
              <div>
                <span className="text-xs font-bold text-teal-300 block">Amazon Vine Item ($0 / ETV Tax Basis)</span>
                <span className="text-[11px] text-slate-400">Tracks Vine ETV &amp; estimated tax cost separately from paid inventory</span>
              </div>
              <input
                type="checkbox"
                checked={isVineItem}
                onChange={e => {
                  const checked = e.target.checked;
                  setIsVineItem(checked);
                  if (checked && unitPrice === '') setUnitPrice('0.00');
                }}
                className="rounded border-slate-700 bg-slate-950 text-teal-400 focus:ring-teal-500 h-4 w-4"
              />
            </label>

            {isVineItem && (
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-[10px] font-semibold text-slate-400 uppercase mb-1">Vine ETV ($)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    className="input-field text-xs font-mono"
                    placeholder="0.00"
                    value={etv}
                    onChange={e => setEtv(e.target.value)}
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[10px] font-semibold text-slate-400 uppercase">Vine Tax Cost ($)</label>
                    {taxCost && Number(taxCost) > 0 && (
                      <button
                        type="button"
                        onClick={() => setUnitPrice(Number(taxCost).toFixed(2))}
                        className="text-[10px] font-semibold text-amber-400 hover:underline cursor-pointer"
                      >
                        Use as Cost
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    className="input-field text-xs font-mono"
                    placeholder="0.00"
                    value={taxCost}
                    onChange={e => {
                      const next = e.target.value;
                      setTaxCost(next);
                      const parsed = parseFloat(next);
                      if (isVineItem && next !== '' && Number.isFinite(parsed) && parsed >= 0) {
                        setUnitPrice(parsed.toFixed(2));
                      }
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Notes */}
          <div>
            <label className="block text-[11px] font-semibold text-slate-400 mb-1.5 uppercase tracking-wide">
              Notes <span className="text-slate-600 font-normal normal-case">(optional)</span>
            </label>
            <textarea
              rows={2}
              className="input-field text-sm resize-none"
              placeholder="Condition, variant, listing notes..."
              value={notes}
              onChange={e => setNotes(e.target.value)}
            />
          </div>

          {/* Invoice ref preview */}
          {(orderId || asin) && (
            <div className="px-3 py-2 rounded-lg bg-slate-800/60 border border-slate-700/40">
              <p className="text-[10px] text-slate-500 uppercase tracking-wide mb-0.5">Invoice Reference (auto-generated)</p>
              <p className="text-xs font-mono text-amber-400">
                {orderId ? `AMAZON-ORDER-${orderId}` : `AMAZON-${asin}-${new Date().toISOString().split('T')[0]}`}
              </p>
            </div>
          )}

          {/* Error */}
          {error && (
            <div className="p-3 rounded-xl bg-red-950/40 border border-red-800/40 text-red-400 text-xs flex gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" /> {error}
            </div>
          )}

          {/* Success */}
          {success && (
            <div className="p-3 rounded-xl bg-emerald-950/40 border border-emerald-800/40 text-emerald-400 text-xs flex gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" /> Item added to inventory!
            </div>
          )}

          {/* Actions */}
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={handleClose}
              className="flex-1 px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-400 bg-slate-800/60 hover:bg-slate-700/60 border border-slate-700 transition-all"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || success || (!asin && !orderId)}
              className="flex-1 btn-primary px-4 py-2.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting
                ? <><Loader2 className="w-4 h-4 animate-spin" /> Adding...</>
                : success
                  ? <><CheckCircle2 className="w-4 h-4" /> Added!</>
                  : <><ShoppingCart className="w-4 h-4" /> Add to Inventory</>
              }
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
