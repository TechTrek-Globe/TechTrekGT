import React, { useState } from 'react';
import { Loader2, ListChecks } from 'lucide-react';
import { isMultiSelectAspect, detectAspectValueCorruption, splitMultiAspectValues } from '../../utils/ebayAspectsForm';

/**
 * Structured eBay Item Specifics inputs driven by the Taxonomy aspects payload.
 * Required aspects render first; selection-only aspects use the taxonomy value list.
 */
export function EbayAspectFields({
  aspectDefs = [],
  aspectValues = {},
  onChangeAspect,
  missingRequired = [],
  loadingAspects = false,
  error = '',
  categoryId = ''
}) {
  const [showAllRecommended, setShowAllRecommended] = useState(false);
  if (!categoryId) return null;
  if (loadingAspects) {
    return (
      <div className="p-2.5 rounded-lg bg-slate-950/60 border border-slate-800 text-[11px] text-slate-400 flex items-center gap-2">
        <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-400" />
        <span>Loading eBay item specifics...</span>
      </div>
    );
  }
  if (error) {
    return (
      <div className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/30 text-[11px] text-amber-200 min-w-0 break-words">
        {error}
      </div>
    );
  }
  if (!Array.isArray(aspectDefs) || aspectDefs.length === 0) return null;

  const requiredDefs = aspectDefs.filter(def => def.required);
  const recommendedDefs = aspectDefs.filter(def => !def.required);
  const visibleRecommended = showAllRecommended ? recommendedDefs : recommendedDefs.slice(0, 8);

  const renderDef = def => {
    const name = def.name;
    const rawValue = aspectValues?.[name];
    const values = Array.isArray(def.values) ? def.values : [];
    const isSelectionOnly = String(def?.mode || 'FREE_TEXT').trim().toUpperCase() === 'SELECTION_ONLY';
    const hasStrictChoices = isSelectionOnly && values.length > 0;
    const hasSuggestions = !isSelectionOnly && values.length > 0;
    const isMulti = isMultiSelectAspect(def);
    const isPlayerAspect = /^(player|player\/athlete|athlete|signer)$/i.test(String(name || '').trim());
    const isMissing = def.required && missingRequired.includes(name);
    const inputId = `listing-aspect-${String(name).replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`;
    const datalistId = hasSuggestions ? `${inputId}-suggestions` : undefined;
    const corruptHits = detectAspectValueCorruption(name, rawValue, { def });
    const displayValue = Array.isArray(rawValue)
      ? (isPlayerAspect ? rawValue.join(' | ') : rawValue.join(', '))
      : String(rawValue == null ? '' : rawValue);
    return (
      <div key={name} className="space-y-1 min-w-0">
        <label htmlFor={inputId} className="text-[10px] font-bold uppercase tracking-wider text-slate-400 block min-w-0 break-words">
          {name}{def.required ? ' *' : ''}
        </label>
        {hasStrictChoices ? (
          <select
            id={inputId}
            multiple={isMulti}
            size={isMulti ? Math.min(4, Math.max(2, values.length)) : undefined}
            value={isMulti ? (Array.isArray(rawValue) ? rawValue : []) : String(rawValue == null ? '' : rawValue)}
            onChange={e => {
              if (!onChangeAspect) return;
              if (isMulti) {
                const picked = Array.from(e.target.selectedOptions || []).map(o => o.value).filter(Boolean);
                onChangeAspect(name, picked);
              } else {
                onChangeAspect(name, e.target.value);
              }
            }}
            className={`w-full max-w-full min-w-0 truncate pr-8 px-3 py-2 rounded-xl bg-slate-950 border text-xs font-semibold text-slate-200 focus:outline-none focus:border-amber-500 ${isMulti ? 'overflow-y-auto max-h-24' : ''} ${isMissing ? 'border-amber-500/50' : 'border-slate-800'}`}
          >
            {!isMulti && <option value="">{`Select ${String(name).toLowerCase()}...`}</option>}
            {values.map(value => (
              <option key={`${name}-${value}`} value={value}>{value}</option>
            ))}
          </select>
        ) : (
          <>
            <input
              id={inputId}
              type="text"
              list={datalistId}
              value={displayValue}
              onChange={e => {
                if (!onChangeAspect) return;
                const nextText = e.target.value;
                if (isMulti || (isPlayerAspect && (nextText.includes('|') || nextText.includes(';')))) {
                  onChangeAspect(name, splitMultiAspectValues(nextText, values));
                } else {
                  onChangeAspect(name, nextText);
                }
              }}
              placeholder={isPlayerAspect ? 'Enter name (use | for multiple signers)' : `Enter ${String(name).toLowerCase()}`}
              className={`w-full max-w-full min-w-0 px-3 py-2 rounded-xl bg-slate-950 border text-xs font-semibold text-slate-200 focus:outline-none focus:border-amber-500 ${corruptHits.length > 0 ? 'border-rose-500/70' : (isMissing ? 'border-amber-500/50' : 'border-slate-800')}`}
            />
            {hasSuggestions && (
              <datalist id={datalistId}>
                {values.map(value => (
                  <option key={`${name}-${value}`} value={value} />
                ))}
              </datalist>
            )}
          </>
        )}
        {corruptHits.length > 0 && (
          <div className="text-[10px] text-rose-300 font-semibold" data-testid={`aspect-corrupt-${inputId}`}>
            {corruptHits.map(c => c.message).join(' ')}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
          <ListChecks className="w-3 h-3 text-amber-400" />
          eBay Item Specifics
        </span>
        <span className="text-[10px] text-slate-400">
          {requiredDefs.length} required / {recommendedDefs.length} recommended
        </span>
      </div>

      {requiredDefs.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {requiredDefs.map(renderDef)}
        </div>
      )}

      {recommendedDefs.length > 0 && (
        <details className="min-w-0" open={requiredDefs.length === 0}>
          <summary className="cursor-pointer text-[10px] font-bold uppercase tracking-wider text-slate-400 select-none">
            Recommended specifics ({recommendedDefs.length})
          </summary>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-2.5">
            {visibleRecommended.map(renderDef)}
          </div>
          {recommendedDefs.length > 8 && (
            <button
              type="button"
              onClick={() => setShowAllRecommended(prev => !prev)}
              className="mt-2 px-2.5 py-1 rounded-lg text-[10px] font-bold bg-slate-900 hover:bg-slate-800 text-slate-300 border border-slate-800"
            >
              {showAllRecommended ? 'Show fewer' : `Show all ${recommendedDefs.length}`}
            </button>
          )}
        </details>
      )}

      {missingRequired.length > 0 && (
        <div className="p-2 rounded-lg text-[11px] border bg-amber-950/50 border-amber-500/40 text-amber-200 min-w-0 break-words">
          {`Required eBay item specifics missing: ${missingRequired.join(', ')}.`}
        </div>
      )}
    </div>
  );
}
