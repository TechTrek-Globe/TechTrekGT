import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  Globe, ChevronDown, ChevronUp, RefreshCw, Loader2, AlertCircle,
  CheckCircle2, Sparkles, Tag, ShieldCheck, Check, Plus
} from 'lucide-react';
import {
  fetchEbayItemSnapshot,
  fetchEbayTaxonomySuggest,
  fetchEbayTaxonomyAspects,
  fetchEbayAccountPolicies
} from '../../utils/auctionApi';
import {
  resolveLiveEbayListingId,
  buildLiveEbayDiffFields,
  mapOutpostItemToTaxonomyAspects
} from '../../utils/ebayEnrichment';

export function EbayIntelligenceDrawer({
  item,
  title,
  productType,
  brand,
  specs,
  condition,
  conditionHeader,
  targetNet,
  athlete,
  teamOrBand,
  sportOrGenre,
  authenticator,
  certNumber,
  inscription,
  size,
  isWearable,
  isCustomJersey,
  isPickguardSignedGuitar,
  ebayCategoryId,
  ebayCategoryPath,
  onChangeEbayCategory,
  shippingPolicy,
  returnPolicy,
  onChangeShippingPolicy,
  onChangeReturnPolicy,
  onApplyLiveSnapshot,
  onUpsertSpec
}) {
  const [expanded, setExpanded] = useState(Boolean(item?.ebay_listing_id));

  // Section 1: Live eBay Snapshot Pull & Selective Diff Apply
  const [listingIdInput, setListingIdInput] = useState(() => resolveLiveEbayListingId(item));
  const [pullingSnapshot, setPullingSnapshot] = useState(false);
  const [snapshotMsg, setSnapshotMsg] = useState(null);
  const [snapshotData, setSnapshotData] = useState(null);
  const [selectedDiffFields, setSelectedDiffFields] = useState({
    title: false,
    price: true,
    condition: true,
    category: true,
    aspects: true,
    images: true
  });
  const snapshotReqIdRef = useRef(0);

  // Section 2: Commerce Taxonomy Suggestions & Item Specifics
  const [loadingSuggest, setLoadingSuggest] = useState(false);
  const [suggestMsg, setSuggestMsg] = useState(null);
  const [suggestions, setSuggestions] = useState([]);
  const [manualCategoryId, setManualCategoryId] = useState(ebayCategoryId || '');
  const [loadingAspects, setLoadingAspects] = useState(false);
  const [aspectsData, setAspectsData] = useState(null);
  const [aspectDraftValues, setAspectDraftValues] = useState({});
  const suggestReqIdRef = useRef(0);
  const aspectsReqIdRef = useRef(0);

  // Section 3: Seller Account Policies
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [policiesMsg, setPoliciesMsg] = useState(null);
  const [policiesData, setPoliciesData] = useState(null);
  const policiesReqIdRef = useRef(0);

  useEffect(() => {
    setListingIdInput(resolveLiveEbayListingId(item));
    setSnapshotData(null);
    setSnapshotMsg(null);
    setSuggestions([]);
    setSuggestMsg(null);
    setAspectsData(null);
    setAspectDraftValues({});
  }, [item?.id, item?.ebay_listing_id]);

  useEffect(() => {
    setManualCategoryId(ebayCategoryId || '');
  }, [ebayCategoryId]);

  const diffPreview = useMemo(() => buildLiveEbayDiffFields(snapshotData, {
    title,
    targetNet,
    condition,
    conditionHeader,
    categoryId: ebayCategoryId,
    specs
  }), [snapshotData, title, targetNet, condition, conditionHeader, ebayCategoryId, specs]);

  const aspectMapping = useMemo(() => {
    if (!aspectsData) return { mappedRequired: [], missingRequired: [], mappedRecommended: [] };
    return mapOutpostItemToTaxonomyAspects(aspectsData.required, aspectsData.recommended, {
      brand,
      specs,
      athlete,
      teamOrBand,
      sportOrGenre,
      authenticator,
      certNumber,
      inscription,
      size,
      isWearable,
      isCustomJersey,
      isPickguardSignedGuitar
    });
  }, [
    aspectsData, brand, specs, athlete, teamOrBand, sportOrGenre,
    authenticator, certNumber, inscription, size, isWearable,
    isCustomJersey, isPickguardSignedGuitar
  ]);

  const handlePullSnapshot = async () => {
    const cleanTarget = (listingIdInput || resolveLiveEbayListingId(item) || '').trim();
    if (!cleanTarget) {
      setSnapshotMsg({
        type: 'error',
        text: 'Enter a 12-digit eBay Listing ID or URL (or link one on the Financials tab first).'
      });
      return;
    }

    const reqId = ++snapshotReqIdRef.current;
    setPullingSnapshot(true);
    setSnapshotMsg(null);
    setExpanded(true);

    try {
      const data = await fetchEbayItemSnapshot(cleanTarget);
      if (reqId !== snapshotReqIdRef.current) return;
      setSnapshotData(data);
      const sourceLabel = data.source === 'inventory'
        ? 'Inventory API fallback'
        : 'Browse API';
      setSnapshotMsg({
        type: 'success',
        text: `Pulled #${data.legacyItemId || data.itemId} via ${sourceLabel}. Review fields below before applying.`
      });
    } catch (e) {
      if (reqId !== snapshotReqIdRef.current) return;
      setSnapshotData(null);
      setSnapshotMsg({
        type: 'error',
        text: e?.message || 'Failed to pull live eBay listing details.'
      });
    } finally {
      if (reqId === snapshotReqIdRef.current) {
        setPullingSnapshot(false);
      }
    }
  };

  const handleApplySelectedDiff = () => {
    if (!snapshotData || !onApplyLiveSnapshot) return;
    onApplyLiveSnapshot(snapshotData, selectedDiffFields);
    setSnapshotMsg({
      type: 'success',
      text: 'Selected live eBay fields applied to your listing draft. Click Save Item to persist.'
    });
    setSnapshotData(null);
  };

  const handleLoadCategorySuggestions = async () => {
    const q = (title || item?.item_name || productType || '').trim();
    if (!q || q.length < 2) {
      setSuggestMsg({ type: 'error', text: 'Enter a product title before requesting category suggestions.' });
      return;
    }

    const reqId = ++suggestReqIdRef.current;
    setLoadingSuggest(true);
    setSuggestMsg(null);
    setExpanded(true);
    try {
      const data = await fetchEbayTaxonomySuggest(q);
      if (reqId !== suggestReqIdRef.current) return;
      const list = Array.isArray(data?.suggestions) ? data.suggestions : [];
      setSuggestions(list);
      if (list.length === 0) {
        setSuggestMsg({ type: 'info', text: 'No matching eBay leaf categories returned for this title.' });
      }
    } catch (e) {
      if (reqId !== suggestReqIdRef.current) return;
      setSuggestMsg({ type: 'error', text: e?.message || 'Failed to load eBay category suggestions.' });
    } finally {
      if (reqId === suggestReqIdRef.current) {
        setLoadingSuggest(false);
      }
    }
  };

  const handleSelectCategory = async (categoryId, categoryPath = '') => {
    const cleanId = String(categoryId || '').replace(/[^0-9]/g, '').trim();
    if (!cleanId) return;
    setManualCategoryId(cleanId);
    if (onChangeEbayCategory) {
      onChangeEbayCategory(cleanId, categoryPath);
    }

    const reqId = ++aspectsReqIdRef.current;
    setLoadingAspects(true);
    setSuggestMsg(null);
    try {
      const data = await fetchEbayTaxonomyAspects(cleanId);
      if (reqId !== aspectsReqIdRef.current) return;
      setAspectsData(data);
    } catch (e) {
      if (reqId !== aspectsReqIdRef.current) return;
      setSuggestMsg({ type: 'error', text: e?.message || `Failed to load specifics for category ${cleanId}.` });
    } finally {
      if (reqId === aspectsReqIdRef.current) {
        setLoadingAspects(false);
      }
    }
  };

  const handleLoadPolicies = async () => {
    const reqId = ++policiesReqIdRef.current;
    setLoadingPolicies(true);
    setPoliciesMsg(null);
    setExpanded(true);
    try {
      const data = await fetchEbayAccountPolicies();
      if (reqId !== policiesReqIdRef.current) return;
      setPoliciesData(data);
      if (data?.opted_in === false) {
        setPoliciesMsg({
          type: 'info',
          text: 'Your eBay account is not opted into Business Policies; Outpost will use standard flat-rate shipping & 30-day return defaults.'
        });
      }
    } catch (e) {
      if (reqId !== policiesReqIdRef.current) return;
      setPoliciesMsg({ type: 'error', text: e?.message || 'Failed to load eBay Business Policies.' });
    } finally {
      if (reqId === policiesReqIdRef.current) {
        setLoadingPolicies(false);
      }
    }
  };

  const handleApplyRecommendedPolicies = () => {
    if (!policiesData) return;
    if (policiesData.recommended_shipping_policy && onChangeShippingPolicy) {
      onChangeShippingPolicy(policiesData.recommended_shipping_policy);
    }
    if (policiesData.recommended_return_policy && onChangeReturnPolicy) {
      onChangeReturnPolicy(policiesData.recommended_return_policy);
    }
    setPoliciesMsg({ type: 'success', text: 'Applied seller eBay shipping and return policies to template copy.' });
  };

  return (
    <div className="rounded-xl border border-indigo-500/25 bg-slate-900/80 overflow-hidden">
      <div
        onClick={() => setExpanded(prev => !prev)}
        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-slate-950/70 hover:bg-slate-900/80 transition-colors cursor-pointer select-none"
      >
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Globe className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
          <span className="min-w-0 break-words text-xs font-bold text-slate-200">
            eBay Intelligence: Live Pull, Category Specifics &amp; Policies
          </span>
          {item?.ebay_listing_id && (
            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              Linked #{item.ebay_listing_id}
            </span>
          )}
          {ebayCategoryId && (
            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
              Cat #{ebayCategoryId}
            </span>
          )}
        </div>

        <span className="text-[11px] font-bold text-slate-400 flex items-center gap-1 shrink-0">
          <span>{expanded ? 'Collapse' : 'Expand'}</span>
          {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </span>
      </div>

      {expanded && (
        <div className="p-3.5 border-t border-slate-800 space-y-4 bg-slate-950/40">
          {/* 1. Pull Live eBay Listing */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-300">
                1. Pull Live / Ended eBay Listing (Browse + Inventory Fallback)
              </span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={listingIdInput}
                onChange={e => setListingIdInput(e.target.value)}
                placeholder="12-digit eBay Item ID or URL (auto-reads linked ebay_listing_id)"
                className="flex-1 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
              />
              <button
                type="button"
                onClick={handlePullSnapshot}
                disabled={pullingSnapshot}
                className="px-3.5 py-1.5 rounded-xl text-xs font-bold text-slate-950 bg-indigo-400 hover:bg-indigo-300 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
              >
                {pullingSnapshot ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>{pullingSnapshot ? 'Pulling...' : 'Pull Live eBay Listing'}</span>
              </button>
            </div>

            {snapshotMsg && (
              <div className={`p-2 rounded-lg text-xs flex items-center gap-2 border ${
                snapshotMsg.type === 'success'
                  ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
                  : 'bg-rose-950/40 text-rose-300 border-rose-800'
              }`}>
                {snapshotMsg.type === 'success'
                  ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                  : <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />}
                <span className="flex-1">{snapshotMsg.text}</span>
              </div>
            )}

            {diffPreview && (
              <div className="p-3 rounded-xl bg-slate-900/90 border border-indigo-500/40 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-bold text-indigo-200">
                    Selective Diff Preview (#{diffPreview.itemId} via {diffPreview.source})
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSnapshotData(null)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 border border-slate-700 cursor-pointer"
                    >
                      Dismiss
                    </button>
                    <button
                      type="button"
                      onClick={handleApplySelectedDiff}
                      className="px-3 py-1 rounded-lg text-[11px] font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3 h-3" />
                      <span>Apply Selected Fields</span>
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  {Object.entries(diffPreview.fields).map(([key, info]) => {
                    if (!info.hasValue) return null;
                    const checked = Boolean(selectedDiffFields[key]);
                    const displayVal = info.incoming != null && info.incoming !== ''
                      ? String(info.incoming)
                      : (info.incomingPreview || `${info.incomingCount || 0} item(s)`);
                    return (
                      <label
                        key={key}
                        className={`flex items-start gap-2 p-2 rounded-lg border cursor-pointer ${
                          checked
                            ? 'bg-indigo-950/30 border-indigo-500/40 text-slate-200'
                            : 'bg-slate-950/60 border-slate-800 text-slate-400'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={e => setSelectedDiffFields(prev => ({ ...prev, [key]: e.target.checked }))}
                          className="mt-0.5 rounded border-slate-700 bg-slate-950 text-indigo-400"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-bold text-slate-200">{info.label}</div>
                          <div className="text-[10px] text-slate-400 truncate" title={displayVal}>
                            {displayVal}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 2. Smart Category & Required Item Specifics */}
          <div className="pt-3 border-t border-slate-800/80 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1">
                <Tag className="w-3 h-3" />
                <span>2. eBay Category &amp; Required Item Specifics (Taxonomy API)</span>
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleLoadCategorySuggestions}
                  disabled={loadingSuggest}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-amber-200 bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 disabled:opacity-50 flex items-center gap-1 cursor-pointer"
                >
                  {loadingSuggest ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                  <span>Suggest Categories</span>
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={manualCategoryId}
                onChange={e => setManualCategoryId(e.target.value.replace(/[^0-9]/g, ''))}
                placeholder="eBay Leaf Category ID (e.g. 27272)"
                className="w-full sm:w-56 px-3 py-1.5 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-500"
              />
              <button
                type="button"
                onClick={() => handleSelectCategory(manualCategoryId, ebayCategoryPath)}
                disabled={!manualCategoryId || loadingAspects}
                className="px-3 py-1.5 rounded-xl text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-700 border border-slate-700 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
              >
                {loadingAspects ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />}
                <span>Load Category Specifics</span>
              </button>
              {ebayCategoryPath && (
                <span className="text-[11px] text-slate-400 self-center truncate">{ebayCategoryPath}</span>
              )}
            </div>

            {suggestMsg && (
              <div className={`p-2 rounded-lg text-xs flex items-center gap-2 border ${
                suggestMsg.type === 'error'
                  ? 'bg-rose-950/40 text-rose-300 border-rose-800'
                  : 'bg-blue-950/40 text-blue-300 border-blue-800'
              }`}>
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{suggestMsg.text}</span>
              </div>
            )}

            {suggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {suggestions.map(s => {
                  const active = String(s.categoryId) === String(ebayCategoryId);
                  return (
                    <button
                      key={s.categoryId}
                      type="button"
                      onClick={() => handleSelectCategory(s.categoryId, s.path)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors text-left cursor-pointer ${
                        active
                          ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                          : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-amber-500/50'
                      }`}
                    >
                      <span className="font-mono font-bold text-amber-400 mr-1.5">#{s.categoryId}</span>
                      <span>{s.path || s.categoryName}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {aspectsData && (
              <div className="p-3 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <span className="font-bold text-slate-200">
                    Category #{aspectsData.category_id} Specifics:
                    <span className="ml-1.5 text-emerald-400">
                      {aspectMapping.mappedRequired.length - aspectMapping.missingRequired.length}/{aspectMapping.mappedRequired.length} Required Mapped
                    </span>
                  </span>
                  {aspectMapping.missingRequired.length > 0 && (
                    <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] font-bold">
                      {aspectMapping.missingRequired.length} Required Missing
                    </span>
                  )}
                </div>

                {aspectMapping.mappedRequired.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {aspectMapping.mappedRequired.map(asp => {
                      const draftVal = aspectDraftValues[asp.name] ?? '';
                      return (
                        <div
                          key={asp.name}
                          className={`p-2 rounded-lg border text-[11px] space-y-1 min-w-0 ${
                            asp.isSatisfied
                              ? 'bg-emerald-950/25 border-emerald-700/40'
                              : 'bg-amber-950/25 border-amber-500/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 min-w-0">
                            <span className="font-bold text-slate-200">
                              {asp.name} <span className="text-rose-400">*</span>
                            </span>
                            {asp.isSatisfied ? (
                              <span className="text-[10px] font-mono text-emerald-300 truncate max-w-[140px]">
                                {asp.mappedValue}
                              </span>
                            ) : (
                              <span className="text-[10px] font-semibold text-amber-300">Needs Value</span>
                            )}
                          </div>
                          {!asp.isSatisfied && (
                            <div className="flex items-center gap-1.5 min-w-0">
                              {asp.values.length > 0 ? (
                                <select
                                  value={draftVal}
                                  onChange={e => setAspectDraftValues(prev => ({ ...prev, [asp.name]: e.target.value }))}
                                  className="w-full max-w-full min-w-0 flex-1 truncate pr-8 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                                >
                                  <option value="">Select {asp.name}...</option>
                                  {asp.values.map(v => <option key={v} value={v}>{v}</option>)}
                                </select>
                              ) : (
                                <input
                                  type="text"
                                  value={draftVal}
                                  onChange={e => setAspectDraftValues(prev => ({ ...prev, [asp.name]: e.target.value }))}
                                  placeholder={`Enter ${asp.name}`}
                                  className="min-w-0 flex-1 px-2 py-1 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                                />
                              )}
                              <button
                                type="button"
                                disabled={!draftVal.trim()}
                                onClick={() => onUpsertSpec && onUpsertSpec(asp.name, draftVal.trim())}
                                className="shrink-0 px-2 py-1 rounded bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-slate-950 font-bold text-[10px] flex items-center gap-0.5 cursor-pointer"
                              >
                                <Plus className="w-3 h-3" />
                                <span>Add</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {aspectMapping.mappedRecommended.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Recommended Specifics (Click to Add to Specs)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {aspectMapping.mappedRecommended.slice(0, 12).map(asp => (
                        <button
                          key={asp.name}
                          type="button"
                          onClick={() => {
                            const preset = asp.mappedValue || asp.values[0] || '';
                            if (preset && onUpsertSpec) {
                              onUpsertSpec(asp.name, preset);
                            }
                          }}
                          className={`px-2 py-0.5 rounded text-[10px] border cursor-pointer ${
                            asp.isSatisfied
                              ? 'bg-emerald-950/30 border-emerald-700/40 text-emerald-300'
                              : 'bg-slate-950 border-slate-700 text-slate-300 hover:border-amber-500/40'
                          }`}
                        >
                          {asp.name}{asp.isSatisfied ? `: ${asp.mappedValue}` : (asp.values[0] ? ` (+ ${asp.values[0]})` : '')}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 3. Seller Business Policies */}
          <div className="pt-3 border-t border-slate-800/80 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                3. Seller eBay Business Policies (Handling &amp; Returns)
              </span>
              <button
                type="button"
                onClick={handleLoadPolicies}
                disabled={loadingPolicies}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-emerald-200 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 disabled:opacity-50 flex items-center gap-1 cursor-pointer"
              >
                {loadingPolicies ? <Loader2 className="w-3 h-3 animate-spin" /> : <RefreshCw className="w-3 h-3" />}
                <span>{policiesData ? 'Refresh Policies' : 'Load eBay Policies'}</span>
              </button>
            </div>

            {policiesMsg && (
              <div className={`p-2 rounded-lg text-xs border ${
                policiesMsg.type === 'success'
                  ? 'bg-emerald-950/40 text-emerald-300 border-emerald-800'
                  : policiesMsg.type === 'info'
                    ? 'bg-blue-950/40 text-blue-300 border-blue-800'
                    : 'bg-rose-950/40 text-rose-300 border-rose-800'
              }`}>
                {policiesMsg.text}
              </div>
            )}

            {policiesData && policiesData.opted_in && (
              <div className="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 text-[11px]">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <div className="text-[10px] uppercase text-slate-500 font-bold">Default Shipping Policy</div>
                    <div className="text-slate-200">{policiesData.recommended_shipping_policy || shippingPolicy}</div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase text-slate-500 font-bold">Default Return Policy</div>
                    <div className="text-slate-200">{policiesData.recommended_return_policy || returnPolicy}</div>
                  </div>
                </div>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleApplyRecommendedPolicies}
                    className="px-3 py-1 rounded-lg text-[11px] font-bold text-slate-950 bg-emerald-400 hover:bg-emerald-300 flex items-center gap-1 cursor-pointer"
                  >
                    <Check className="w-3 h-3" />
                    <span>Apply Real eBay Policies to Template</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
