import React, { useState } from 'react';
import { Search, Loader2, Tag, CheckCircle2 } from 'lucide-react';

/**
 * First-class eBay leaf category control for the listing details form.
 * Suggests categories from the title via fetchEbayTaxonomySuggest and also accepts a manual id.
 */
export function EbayCategoryPicker({
  ebayCategoryId = '',
  ebayCategoryPath = '',
  onChangeCategory,
  onSuggest,
  suggestions = [],
  loadingSuggest = false,
  disabled = false
}) {
  const [manualId, setManualId] = useState('');

  const handleApplyManual = () => {
    const clean = String(manualId || '').replace(/[^0-9]/g, '').trim();
    if (!clean || !onChangeCategory) return;
    onChangeCategory(clean, '');
    setManualId('');
  };

  return (
    <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800 space-y-2 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5 min-w-0">
          <Tag className="w-3 h-3 text-amber-400 shrink-0" />
          eBay Category
        </span>
        <button
          type="button"
          disabled={disabled || loadingSuggest}
          onClick={() => onSuggest && onSuggest()}
          className="px-2.5 py-1 rounded-lg text-[10px] font-bold bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/30 disabled:opacity-50 flex items-center gap-1.5 shrink-0"
        >
          {loadingSuggest ? <Loader2 className="w-3 h-3 animate-spin" /> : <Search className="w-3 h-3" />}
          <span>Suggest from title</span>
        </button>
      </div>

      {ebayCategoryId ? (
        <div className="flex items-start gap-2 min-w-0">
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-[11px] font-bold text-emerald-200 min-w-0 break-words">
              {ebayCategoryPath || `Category #${ebayCategoryId}`}
            </p>
            <p className="text-[10px] text-slate-400 font-mono">#{ebayCategoryId}</p>
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-slate-300">No eBay category selected yet. Suggest one from the title or enter an id.</p>
      )}

      {suggestions.length > 0 && (
        <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
          {suggestions.map(s => {
            const cid = String(s?.categoryId || '').trim();
            if (!cid) return null;
            const active = String(ebayCategoryId) === cid;
            return (
              <button
                key={cid}
                type="button"
                onClick={() => onChangeCategory && onChangeCategory(cid, s?.path || s?.categoryName || '')}
                className={`w-full text-left px-2.5 py-1.5 rounded-lg border text-[11px] min-w-0 ${
                  active
                    ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                    : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-amber-500/40 hover:text-amber-200'
                }`}
              >
                <span className="block truncate font-semibold">{s?.path || s?.categoryName}</span>
                <span className="block text-[10px] text-slate-400 font-mono">#{cid}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-1.5 min-w-0">
        <input
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          value={manualId}
          onChange={e => setManualId(e.target.value.replace(/[^0-9]/g, ''))}
          placeholder="Or enter category id"
          className="w-full min-w-0 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-500"
        />
        <button
          type="button"
          disabled={disabled || !manualId}
          onClick={handleApplyManual}
          className="px-2.5 py-1.5 rounded-lg text-[10px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 disabled:opacity-40 shrink-0"
        >
          Apply
        </button>
      </div>
    </div>
  );
}
