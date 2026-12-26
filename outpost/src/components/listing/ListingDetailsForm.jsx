import React, { useMemo } from 'react';
import {
  Globe, Sparkles, ChevronUp, ChevronDown, ClipboardPaste,
  RefreshCw, Loader2, CheckCircle2, AlertCircle, ShieldCheck, Check, Save
} from 'lucide-react';
import { ITEM_CONDITIONS } from '../../utils/itemCategories';
import {
  buildConditionPolicyOptions,
  matchConditionOption,
  pickAllowedConditionLabel
} from '../../../functions/utils/ebayConditionPolicy.js';
import { ITEM_TYPE_GROUPS, resolveListingFormConfig } from '../../utils/listingFormConfig';
import { PhotoDropExtractor } from './PhotoDropExtractor';
import { EbayCategoryPicker } from './EbayCategoryPicker';
import { EbayAspectFields } from './EbayAspectFields';
import { formatTargetNetInput } from '../../utils/ebayEnrichment';
import { EBAY_FIELD_LIMITS } from '../../utils/ebayFieldLimits';

export function ListingDetailsForm({
  itemId,
  itemType,
  onChangeItemType,
  onApplyPhotoExtraction,
  itemCategory,
  isVinescout,
  showAmazonAssist,
  setShowAmazonAssist,
  asinInput,
  setAsinInput,
  showSmartPaste,
  setShowSmartPaste,
  smartPasteText,
  setSmartPasteText,
  fetchingAmazon,
  handleFetchAmazon,
  handleExtractFromSmartPaste,
  amazonMsg,
  title,
  setTitle,
  brand,
  setBrand,
  productType,
  setProductType,
  condition,
  setCondition,
  conditionHeader,
  setConditionHeader,
  conditionSubheader,
  setConditionSubheader,
  ebayCategoryId,
  ebayCategoryPath = '',
  onChangeEbayCategory,
  onSuggestCategory,
  categorySuggestions = [],
  loadingCategorySuggest = false,
  aspectDefs = [],
  aspectValues = {},
  onChangeAspect,
  missingAspectNames = [],
  loadingAspects = false,
  aspectsError = '',
  categoryConditions,
  loadingCategoryConditions,
  conditionPolicyMessage,
  onApplyPolicyCondition,
  conditionDescriptorDefs = [],
  conditionDescriptorValues,
  conditionDescriptorInfo,
  onDescriptorValueChange,
  onDescriptorInfoChange,
  missingDescriptorNames = [],
  onOpenAiScope,
  generatingReport,
  handleAutoGenerateCondition,
  conditionMsg,
  features,
  setFeatures,
  specs,
  setSpecs,
  compatibility,
  setCompatibility,
  athlete,
  setAthlete,
  teamOrBand,
  setTeamOrBand,
  authenticator,
  setAuthenticator,
  certNumber,
  setCertNumber,
  sportOrGenre,
  setSportOrGenre,
  inscription,
  setInscription,
  size,
  setSize,
  targetNet,
  setTargetNet,
  isWearable,
  setIsWearable,
  isCustomJersey,
  setIsCustomJersey,
  isPickguardSignedGuitar,
  setIsPickguardSignedGuitar,
  description,
  setDescription,
  includedInSale,
  setIncludedInSale,
  savingItem,
  saveSuccess,
  handleSaveItem
}) {
  const formConfig = useMemo(() => resolveListingFormConfig({
    itemType,
    category: itemCategory,
    productType,
    title,
    asinInput,
    compatibility,
    athlete,
    authenticator,
    isWearable,
    isCustomJersey,
    isPickguardSignedGuitar,
    isVinescout,
    categoryId: ebayCategoryId,
    categoryPath: ebayCategoryPath,
    fieldValues: {
      size,
      athlete,
      teamOrBand,
      sportOrGenre,
      authenticator,
      inscription,
      brand,
      asinInput,
      compatibility
    }
  }), [
    itemType, itemCategory, productType, title, asinInput, compatibility,
    athlete, authenticator, isWearable, isCustomJersey,
    isPickguardSignedGuitar, isVinescout,
    ebayCategoryId, ebayCategoryPath,
    size, teamOrBand, sportOrGenre, inscription, brand
  ]);

  const { placeholders } = formConfig;

  const policyOptions = useMemo(
    () => buildConditionPolicyOptions(categoryConditions),
    [categoryConditions]
  );

  const hasCategoryPolicyOptions = policyOptions.length > 0;
  const conditionOptionLabels = hasCategoryPolicyOptions ? policyOptions.map(o => o.label) : ITEM_CONDITIONS;
  const currentConditionAllowed = !hasCategoryPolicyOptions || !condition || Boolean(matchConditionOption(categoryConditions, condition));
  const suggestedPolicyLabel = hasCategoryPolicyOptions ? pickAllowedConditionLabel(categoryConditions, condition) : '';
  const matchedDescriptorOption = hasCategoryPolicyOptions ? matchConditionOption(categoryConditions, condition) : null;
  const hasConditionDescriptors = hasCategoryPolicyOptions && conditionDescriptorDefs.length > 0;
  const policyMessageIsConfirmation = Boolean(conditionPolicyMessage && /^Condition set to /i.test(conditionPolicyMessage));

  return (
    <div className="p-3.5 sm:p-4 rounded-2xl bg-slate-900/90 border border-slate-700/80 space-y-4 shadow-inner">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-amber-400" />
          <h3 className="text-xs font-bold text-slate-200 uppercase tracking-wider">
            Item Details &amp; Specifications
          </h3>
          <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
            {formConfig.profileLabel}
          </span>
        </div>
        <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto">
          <label htmlFor="listing-item-type-select" className="text-[10px] font-bold uppercase tracking-wider text-slate-400 shrink-0">
            Item Type:
          </label>
          <select
            id="listing-item-type-select"
            value={formConfig.resolvedType}
            onChange={e => onChangeItemType(e.target.value)}
            className="w-full max-w-full min-w-0 truncate pr-8 px-2.5 py-1 rounded-lg bg-slate-950 border border-slate-700 text-xs font-semibold text-amber-200 focus:outline-none focus:border-amber-500 cursor-pointer sm:max-w-xs"
          >
            {ITEM_TYPE_GROUPS.map(group => (
              <optgroup key={group.id} label={group.label}>
                {group.options.map(opt => (
                  <option key={opt.id} value={opt.id}>{opt.label}</option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
      </div>

      {/* eBay leaf category: drives condition policies and required Item Specifics */}
      <EbayCategoryPicker
        ebayCategoryId={ebayCategoryId}
        ebayCategoryPath={ebayCategoryPath}
        onChangeCategory={onChangeEbayCategory}
        onSuggest={onSuggestCategory}
        suggestions={categorySuggestions}
        loadingSuggest={loadingCategorySuggest}
      />

      {/* Photo Drop-In AI Interpreter */}
      <PhotoDropExtractor
        itemId={itemId}
        title={title}
        productType={productType}
        itemCategory={itemCategory}
        onApplyExtracted={onApplyPhotoExtraction}
      />

      {/* Collapsible Amazon Product Lookup & Smart Assist (Retail / Vine / Explicit ASIN only) */}
      {formConfig.showAmazonLookup && (
        <div className="rounded-xl border border-slate-800 bg-slate-950/40 overflow-hidden">
          <div
            onClick={() => setShowAmazonAssist(!showAmazonAssist)}
            className="flex items-center justify-between p-2.5 sm:px-3.5 bg-slate-950/70 hover:bg-slate-900/60 transition-colors cursor-pointer select-none"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span className="text-xs font-semibold text-slate-300 truncate">
                Amazon Product Lookup &amp; Smart Assist
              </span>
              {asinInput.trim() && (
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-500/10 text-amber-400 border border-amber-500/20 shrink-0">
                  ASIN: {asinInput.trim()}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {asinInput.trim() && (
                <a
                  href={asinInput.startsWith('http') ? asinInput : `https://www.amazon.com/dp/${asinInput.trim()}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={e => e.stopPropagation()}
                  className="text-[10px] text-amber-400 hover:text-amber-300 font-semibold flex items-center gap-1 bg-amber-500/10 px-2 py-0.5 rounded border border-amber-500/20 transition-colors"
                >
                  <span>Amazon ↗</span>
                </a>
              )}
              <span className="text-[11px] font-bold text-slate-400 flex items-center gap-1">
                {showAmazonAssist ? (
                  <>
                    <span className="hidden sm:inline">Collapse</span>
                    <ChevronUp className="w-3.5 h-3.5" />
                  </>
                ) : (
                  <>
                    <span className="hidden sm:inline text-slate-500">Expand</span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  </>
                )}
              </span>
            </div>
          </div>

          {showAmazonAssist && (
            <div className="p-3.5 border-t border-slate-800/80 space-y-2.5 bg-slate-950/70 animate-in fade-in-0 duration-150">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-slate-400">
                  Fetch specs, features and bullets using an ASIN, Order ID, or direct URL.
                </span>
                <button
                  type="button"
                  onClick={() => setShowSmartPaste(!showSmartPaste)}
                  className={`text-[11px] font-semibold px-2 py-0.5 rounded flex items-center gap-1 border transition-colors cursor-pointer ${
                    showSmartPaste
                      ? 'bg-blue-500/20 text-blue-300 border-blue-500/30'
                      : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <ClipboardPaste className="w-3 h-3" />
                  <span>{showSmartPaste ? 'Hide Smart Paste' : 'Smart Paste'}</span>
                </button>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={asinInput}
                  onChange={e => setAsinInput(e.target.value)}
                  placeholder="Paste Amazon Product URL, ASIN (e.g. B08N5WRWNW), or Order ID"
                  className="flex-1 px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
                <button
                  type="button"
                  onClick={() => handleFetchAmazon()}
                  disabled={fetchingAmazon || !asinInput.trim()}
                  className="px-4 py-2 rounded-xl text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 disabled:cursor-not-allowed transition-all flex items-center gap-1.5 shrink-0 shadow-md shadow-amber-500/10 cursor-pointer"
                >
                  {fetchingAmazon ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Fetching...</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Fetch from Amazon</span>
                    </>
                  )}
                </button>
              </div>

              {showSmartPaste && (
                <div className="p-3 rounded-xl bg-slate-900 border border-blue-900/40 space-y-2 animate-in fade-in-0 duration-150">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-bold text-blue-300 flex items-center gap-1">
                      <ClipboardPaste className="w-3.5 h-3.5 text-blue-400" />
                      1-Click Smart Paste (Bypasses Bot Checks)
                    </span>
                    <span className="text-[10px] text-slate-400">
                      Paste copied text or HTML from Amazon to auto-extract details
                    </span>
                  </div>
                  <textarea
                    rows={3}
                    value={smartPasteText}
                    onChange={e => setSmartPasteText(e.target.value)}
                    placeholder="Paste any text, specifications, bullet points, or page HTML copied from Amazon here..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-blue-500 font-mono"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => handleExtractFromSmartPaste()}
                      disabled={!smartPasteText.trim()}
                      className="px-3 py-1.5 rounded-lg text-xs font-bold text-slate-950 bg-blue-400 hover:bg-blue-300 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Extract &amp; Apply Details</span>
                    </button>
                  </div>
                </div>
              )}

              {amazonMsg && (
                <div className={`p-2.5 rounded-lg text-xs flex items-center gap-2 border ${
                  amazonMsg.type === 'success'
                    ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
                    : amazonMsg.type === 'warning'
                      ? 'bg-amber-950/40 text-amber-300 border-amber-800'
                      : 'bg-rose-950/40 text-rose-300 border-rose-800'
                }`}>
                  {amazonMsg.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0" />
                  )}
                  <span className="flex-1">{amazonMsg.text}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Editable Fields Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="space-y-1 md:col-span-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Product Title / Headline
          </label>
          <input
            type="text"
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder={placeholders.title}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Brand Name
          </label>
          <input
            type="text"
            value={brand}
            onChange={e => setBrand(e.target.value)}
            placeholder={placeholders.brand}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Product Type / Category
          </label>
          <input
            type="text"
            value={productType}
            onChange={e => setProductType(e.target.value)}
            placeholder={placeholders.productType}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
        </div>

        {!formConfig.showMemorabiliaSection && formConfig.showSizeField && (
          <div className="space-y-1 md:col-span-2">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Apparel Size
            </label>
            <input
              type="text"
              value={size}
              onChange={e => setSize(e.target.value)}
              placeholder="e.g. M, L, XL, One Size"
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-500"
            />
          </div>
        )}

        <div className="space-y-1 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Item Condition
            </label>
            {formConfig.isMemorabilia && (
              <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={condition === 'Authentic Used / Game-Used'}
                  onChange={() => setCondition(condition === 'Authentic Used / Game-Used' ? 'Like New' : 'Authentic Used / Game-Used')}
                  className="rounded border-slate-700 bg-slate-950 text-amber-400 focus:ring-amber-500"
                />
                <span>Authentic Used (Game-Used / Played)</span>
              </label>
            )}
          </div>
          {loadingCategoryConditions && (
            <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>Loading eBay category conditions...</span>
            </div>
          )}
          <select
            value={condition}
            onChange={e => setCondition(e.target.value)}
            className="w-full max-w-full min-w-0 truncate pr-8 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-semibold text-slate-200 focus:outline-none focus:border-amber-500"
          >
            {condition && !conditionOptionLabels.includes(condition) && (
              <option value={condition}>{condition}</option>
            )}
            {conditionOptionLabels.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          {hasCategoryPolicyOptions && !currentConditionAllowed && (
            <div className="p-2 rounded-lg text-[11px] border bg-amber-950/50 border-amber-500/40 text-amber-200 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">
                {`"${condition}" is not allowed for this eBay category. Allowed: ${conditionOptionLabels.join(', ')}.`}
              </span>
              {onApplyPolicyCondition && suggestedPolicyLabel && (
                <button
                  type="button"
                  onClick={() => onApplyPolicyCondition(suggestedPolicyLabel)}
                  className="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-400/20 text-amber-100 border border-amber-400/40 hover:bg-amber-400/30 shrink-0 cursor-pointer"
                >
                  {`Use ${suggestedPolicyLabel}`}
                </button>
              )}
            </div>
          )}
          {currentConditionAllowed && (conditionPolicyMessage || hasCategoryPolicyOptions) && (
            <div className={`p-2 rounded-lg text-[11px] border min-w-0 break-words ${
              conditionPolicyMessage && !policyMessageIsConfirmation
                ? 'bg-amber-950/50 border-amber-500/40 text-amber-200'
                : 'bg-emerald-950/40 border-emerald-500/30 text-emerald-200'
            }`}>
              {conditionPolicyMessage
                ? conditionPolicyMessage
                : `eBay category ${ebayCategoryId || ''} allows: ${conditionOptionLabels.join(', ')}.`}
            </div>
          )}
          {hasConditionDescriptors && (
            <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-2 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 min-w-0 break-words">
                  {`eBay Condition Details${ebayCategoryId ? ` (#${ebayCategoryId})` : ''}`}
                </span>
                {matchedDescriptorOption?.condition_description && (
                  <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30 shrink-0">
                    {matchedDescriptorOption.condition_description}
                  </span>
                )}
              </div>
              {conditionDescriptorDefs.map(def => {
                const defId = String(def?.condition_descriptor_id || '').trim();
                const defName = def?.condition_descriptor_name || defId;
                const values = Array.isArray(def?.values) ? def.values : [];
                const isFreeText = def?.mode === 'FREE_TEXT' || values.length === 0;
                const isMulti = !isFreeText && def?.cardinality === 'MULTI';
                const rawValue = conditionDescriptorValues?.[defId];
                const currentText = conditionDescriptorInfo?.[defId] || '';
                const hasValue = isFreeText
                  ? Boolean(String(currentText).trim())
                  : (Array.isArray(rawValue)
                    ? rawValue.some(v => String(v || '').trim())
                    : Boolean(String(rawValue == null ? '' : rawValue).trim()));
                const isMissing = def?.required === true && !hasValue;
                return (
                  <div key={defId} className="space-y-1 min-w-0">
                    <label
                      htmlFor={`listing-condition-descriptor-${defId}`}
                      className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block min-w-0 break-words"
                    >
                      {defName}{def?.required === true ? ' *' : ''}
                    </label>
                    {isFreeText ? (
                      <input
                        id={`listing-condition-descriptor-${defId}`}
                        type="text"
                        value={currentText}
                        maxLength={def?.max_length || 64}
                        placeholder={def?.help_text || 'Enter value'}
                        onChange={e => onDescriptorInfoChange && onDescriptorInfoChange(defId, e.target.value)}
                        className={`w-full max-w-full min-w-0 px-3 py-2 rounded-xl bg-slate-950 border text-xs font-semibold text-slate-200 focus:outline-none focus:border-amber-500 ${isMissing ? 'border-amber-500/50' : 'border-slate-800'}`}
                      />
                    ) : (
                      <select
                        id={`listing-condition-descriptor-${defId}`}
                        multiple={isMulti}
                        size={isMulti ? Math.min(5, Math.max(2, values.length)) : undefined}
                        value={isMulti ? (Array.isArray(rawValue) ? rawValue : []) : String(rawValue == null ? '' : rawValue)}
                        onChange={e => {
                          if (!onDescriptorValueChange) return;
                          if (isMulti) {
                            const picked = Array.from(e.target.selectedOptions || []).map(o => o.value).filter(Boolean);
                            onDescriptorValueChange(defId, picked);
                          } else {
                            onDescriptorValueChange(defId, e.target.value);
                          }
                        }}
                        className={`w-full max-w-full min-w-0 truncate pr-8 px-3 py-2 rounded-xl bg-slate-950 border text-xs font-semibold text-slate-200 focus:outline-none focus:border-amber-500 ${isMulti ? 'overflow-y-auto max-h-24' : ''} ${isMissing ? 'border-amber-500/50' : 'border-slate-800'}`}
                      >
                        {!isMulti && <option value="">{`Select ${String(defName).toLowerCase()}...`}</option>}
                        {values.map(value => (
                          <option key={`${defId}-${value.id}`} value={value.id} title={value.help_text || value.content}>
                            {value.content}
                          </option>
                        ))}
                      </select>
                    )}
                    {def?.help_text && (
                      <p className="text-[10px] text-slate-500 min-w-0 break-words">{def.help_text}</p>
                    )}
                  </div>
                );
              })}
              {missingDescriptorNames.length > 0 && (
                <div className="p-2 rounded-lg text-[11px] border bg-amber-950/50 border-amber-500/40 text-amber-200 min-w-0 break-words">
                  {`Required eBay condition details missing: ${missingDescriptorNames.join(', ')}.`}
                </div>
              )}
              {missingDescriptorNames.length === 0 && (
                <div className="p-2 rounded-lg text-[11px] border bg-emerald-950/40 border-emerald-500/30 text-emerald-200 min-w-0 break-words">
                  eBay condition details are ready and will be sent with the listing.
                </div>
              )}
            </div>
          )}
          {hasCategoryPolicyOptions && currentConditionAllowed && categoryConditions?.requires_descriptors && !hasConditionDescriptors && (
            <div className="p-2 rounded-lg text-[11px] border bg-sky-950/40 border-sky-500/30 text-sky-200 min-w-0 break-words">
              eBay may require card or coin condition descriptors for this category. Add them in eBay Seller Hub after publishing.
            </div>
          )}
          {ebayCategoryId && categoryConditions?.policy_not_required && (
            <div className="p-2 rounded-lg text-[11px] border bg-slate-900/80 border-slate-700/70 text-slate-300 min-w-0 break-words">
              {`eBay category #${ebayCategoryId} has no condition restrictions. Using standard condition options.`}
            </div>
          )}
        </div>

        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Condition Banner Headline
            </label>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => onOpenAiScope && onOpenAiScope('description_only')}
                className="text-[10px] text-amber-300 hover:text-amber-200 font-bold flex items-center gap-1 bg-amber-500/20 px-2 py-0.5 rounded border border-amber-500/30 cursor-pointer"
                title="Open Regenerate with AI (Description only)"
              >
                <Sparkles className="w-3 h-3" />
                <span>AI Description</span>
              </button>
              <button
                type="button"
                onClick={handleAutoGenerateCondition}
                disabled={generatingReport}
                className="text-[10px] text-slate-400 hover:text-slate-300 font-bold flex items-center gap-1 bg-slate-800 px-2 py-0.5 rounded border border-slate-700 disabled:opacity-50 cursor-pointer"
                title="Auto-Gen from 12-digit eBay Item ID"
              >
                {generatingReport ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                <span>eBay Item Report</span>
              </button>
            </div>
          </div>
          {conditionMsg && (
            <div className={`text-[10px] p-2 rounded-lg border ${
              conditionMsg.type === 'error'
                ? 'bg-red-950/60 border-red-500/40 text-red-300'
                : 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300'
            }`}>
              {conditionMsg.text}
            </div>
          )}
          <input
            type="text"
            value={conditionHeader}
            onChange={e => setConditionHeader(e.target.value)}
            placeholder={formConfig.isMemorabilia ? 'e.g. AUTHENTIC HAND-SIGNED COLLECTIBLE' : 'e.g. BRAND NEW IN ORIGINAL UNOPENED BOX'}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Condition Description / Sub-text
            </label>
            <span className={`text-[10px] font-mono ${String(conditionSubheader || '').length > 1000 ? 'text-rose-400 font-bold' : 'text-slate-500'}`}>
              {String(conditionSubheader || '').length}/1000
            </span>
          </div>
          <input
            type="text"
            value={conditionSubheader}
            onChange={e => setConditionSubheader(e.target.value)}
            placeholder={formConfig.isMemorabilia ? 'e.g. Clean display condition, exact item pictured' : 'e.g. Never installed or used'}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
          {String(conditionSubheader || '').length > EBAY_FIELD_LIMITS.conditionDescription && (
            <p className="text-[10px] text-rose-400 font-medium">
              {`Exceeds eBay's ${EBAY_FIELD_LIMITS.conditionDescription}-character limit and will be capped at ${EBAY_FIELD_LIMITS.conditionDescription} characters on push.`}
            </p>
          )}
        </div>

        <div className="space-y-1 md:col-span-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Product Features (1 per line)
          </label>
          <textarea
            rows={4}
            value={features}
            onChange={e => setFeatures(e.target.value)}
            placeholder={placeholders.features}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500 font-mono leading-relaxed"
          />
        </div>

        {ebayCategoryId && (
          <div className="md:col-span-2">
            <EbayAspectFields
              aspectDefs={aspectDefs}
              aspectValues={aspectValues}
              onChangeAspect={onChangeAspect}
              missingRequired={missingAspectNames}
              loadingAspects={loadingAspects}
              error={aspectsError}
              categoryId={ebayCategoryId}
            />
          </div>
        )}

        <div className={`space-y-1 ${formConfig.showVehicleCompatibility ? '' : 'md:col-span-2'}`}>
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Item Specifications (Key: Value)
          </label>
          <textarea
            rows={4}
            value={specs}
            onChange={e => setSpecs(e.target.value)}
            placeholder={placeholders.specs}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500 font-mono leading-relaxed"
          />
        </div>

        {formConfig.showVehicleCompatibility && (
          <div className="space-y-1">
            <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Vehicle Compatibility (Model: Years)
            </label>
            <textarea
              rows={4}
              value={compatibility}
              onChange={e => setCompatibility(e.target.value)}
              placeholder="Make: Kawasaki&#10;Mule 4000: 2009 and newer"
              className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500 font-mono leading-relaxed"
            />
          </div>
        )}

        {/* Memorabilia, Authentication & Platform Rule Guards (Only for Memorabilia Profiles) */}
        {formConfig.showMemorabiliaSection && (
          <div className="md:col-span-2 p-3.5 rounded-xl bg-slate-900/70 border border-amber-500/25 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
                Memorabilia &amp; Authentication Guardrails
              </span>
              <span className="text-[10px] text-slate-400">
                Feeds all 5 platform rule engines (80-char UTF-16 budget, COA check, Pricing math)
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  {formConfig.athleteLabel}
                </label>
                <input
                  type="text"
                  value={athlete}
                  onChange={e => setAthlete(e.target.value)}
                  placeholder="e.g. Brock Bowers, Taylor Swift"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  {formConfig.teamLabel}
                </label>
                <input
                  type="text"
                  value={teamOrBand}
                  onChange={e => setTeamOrBand(e.target.value)}
                  placeholder="e.g. Chicago Bears, Georgia Bulldogs"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Authenticator (COA)
                </label>
                <input
                  type="text"
                  value={authenticator}
                  onChange={e => setAuthenticator(e.target.value)}
                  placeholder="e.g. JSA, PSA/DNA, Beckett, SWAU"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Cert / Hologram #
                </label>
                <input
                  type="text"
                  value={certNumber}
                  onChange={e => setCertNumber(e.target.value)}
                  placeholder="e.g. AB12345"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  {formConfig.sportLabel}
                </label>
                <input
                  type="text"
                  value={sportOrGenre}
                  onChange={e => setSportOrGenre(e.target.value)}
                  placeholder="e.g. NFL, Football, Country"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                />
              </div>

              {formConfig.showInscriptionField && (
                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Inscription (Exact)
                  </label>
                  <input
                    type="text"
                    value={inscription}
                    onChange={e => setInscription(e.target.value)}
                    placeholder="e.g. HOF 98, Go Dawgs"
                    className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
                  />
                </div>
              )}

              {formConfig.showSizeField && (
                <div className="space-y-1">
                  <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    Wearable Size (XL, 52...)
                  </label>
                  <input
                    type="text"
                    value={size}
                    onChange={e => setSize(e.target.value)}
                    placeholder="Apparel only (e.g. XL, 52)"
                    className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono focus:outline-none focus:border-amber-500"
                  />
                </div>
              )}

              <div className="space-y-1">
                <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  Target Net Payout ($)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={formatTargetNetInput(targetNet)}
                  onChange={e => setTargetNet(e.target.value.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1'))}
                  placeholder="e.g. 200"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono tabular-nums focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            {(formConfig.showWearableControls || formConfig.showCustomJerseyCheckbox || formConfig.showPickguardGuitarCheckbox) && (
              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-slate-300">
                {formConfig.showWearableControls && (
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isWearable}
                      onChange={e => setIsWearable(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-950 text-amber-400 focus:ring-amber-500"
                    />
                    <span>Wearable Apparel / Jersey (injects standalone Size token)</span>
                  </label>
                )}
                {formConfig.showCustomJerseyCheckbox && (
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isCustomJersey}
                      onChange={e => setIsCustomJersey(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-950 text-amber-400 focus:ring-amber-500"
                    />
                    <span>Custom Stitched Jersey (strips Nike/NFL/OEM spoofing)</span>
                  </label>
                )}
                {formConfig.showPickguardGuitarCheckbox && (
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isPickguardSignedGuitar}
                      onChange={e => setIsPickguardSignedGuitar(e.target.checked)}
                      className="rounded border-slate-700 bg-slate-950 text-amber-400 focus:ring-amber-500"
                    />
                    <span>Signed Pickguard Display Guitar (strips Fender/Gibson spoofing)</span>
                  </label>
                )}
              </div>
            )}
          </div>
        )}

        <div className="space-y-1 md:col-span-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Detailed Item Description
          </label>
          <textarea
            rows={3}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder={placeholders.description}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500 leading-relaxed"
          />
        </div>

        <div className="space-y-1 md:col-span-2">
          <label className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
            Included in the Sale
          </label>
          <input
            type="text"
            value={includedInSale}
            onChange={e => setIncludedInSale(e.target.value)}
            placeholder={placeholders.included}
            className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-amber-500"
          />
        </div>

        <div className="md:col-span-2 pt-2 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-slate-400">
            Saves all attributes, guardrails, notes, and specs to this item in the database.
          </span>
          <button
            type="button"
            onClick={handleSaveItem}
            disabled={savingItem}
            className="px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 border cursor-pointer bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/30 disabled:opacity-50"
          >
            {savingItem ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : saveSuccess ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Save className="w-3.5 h-3.5" />}
            <span>{savingItem ? 'Saving Changes...' : saveSuccess ? 'Saved to Database!' : 'Save Item Details'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
