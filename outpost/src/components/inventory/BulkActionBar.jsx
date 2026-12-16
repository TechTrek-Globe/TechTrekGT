import React, { useState } from 'react';
import { CheckSquare, X, Loader2, AlertCircle } from 'lucide-react';
import { bulkUpdateItems } from '../../utils/auctionApi';
import { PREP_STATUSES, SOURCE_VENDORS } from '../../utils/itemCategories';

export function BulkActionBar({ selectedIds = [], onClearSelection, onApplied }) {
  const [field, setField] = useState('storage_location');
  const [value, setValue] = useState('');
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');

  if (!selectedIds || selectedIds.length === 0) return null;

  const handleApply = async (e) => {
    e.preventDefault();
    if (selectedIds.length === 0) return;
    setApplying(true);
    setError('');
    try {
      const patch = {};
      if (field === 'reprice_locked') {
        patch.reprice_locked = value === 'true';
      } else {
        patch[field] = value;
      }
      await bulkUpdateItems(selectedIds, patch);
      setValue('');
      if (onApplied) await onApplied();
      if (onClearSelection) onClearSelection();
    } catch (err) {
      setError(err?.message || 'Bulk update failed.');
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="rounded-xl bg-amber-500/10 border border-amber-500/40 px-3 py-2 flex flex-wrap items-center justify-between gap-2 flex-shrink-0">
      <div className="flex items-center gap-2 text-xs font-bold text-amber-300">
        <CheckSquare className="w-4 h-4" />
        <span>{selectedIds.length} selected</span>
      </div>

      {error && (
        <div className="text-xs text-red-300 flex items-center gap-1">
          <AlertCircle className="w-3.5 h-3.5 text-red-400" />
          <span>{error}</span>
        </div>
      )}

      <form onSubmit={handleApply} className="flex items-center gap-2 flex-wrap">
        <select
          value={field}
          onChange={(e) => { setField(e.target.value); setValue(''); }}
          className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200"
        >
          <option value="storage_location">Storage Bin</option>
          <option value="prep_status">Prep Status</option>
          <option value="source_vendor">Source Vendor</option>
          <option value="status">Status</option>
          <option value="reprice_locked">Reprice Lock</option>
        </select>

        {field === 'prep_status' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select prep...</option>
            {PREP_STATUSES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        ) : field === 'source_vendor' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select vendor...</option>
            {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        ) : field === 'status' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select status...</option>
            <option value="Available">Available</option>
            <option value="Listed">Listed</option>
            <option value="Unsold">Unsold</option>
            <option value="Returned">Returned</option>
            <option value="Draft">Draft</option>
          </select>
        ) : field === 'reprice_locked' ? (
          <select value={value} onChange={e => setValue(e.target.value)} required className="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-xs text-slate-200">
            <option value="">Select lock...</option>
            <option value="true">Lock Repricing</option>
            <option value="false">Unlock Repricing</option>
          </select>
        ) : (
          <input
            type="text"
            placeholder="e.g. Bin-A2"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className="bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1 text-xs text-white w-32"
          />
        )}

        <button
          type="submit"
          disabled={applying || (field !== 'storage_location' && !value)}
          className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs flex items-center gap-1 disabled:opacity-50"
        >
          {applying && <Loader2 className="w-3 h-3 animate-spin" />}
          Apply to {selectedIds.length}
        </button>

        <button
          type="button"
          onClick={onClearSelection}
          className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800"
          title="Clear selection"
        >
          <X className="w-4 h-4" />
        </button>
      </form>
    </div>
  );
}
