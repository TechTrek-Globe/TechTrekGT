import React, { useState } from 'react';
import { Pencil, Loader2 } from 'lucide-react';
import { updateItem } from '../../utils/auctionApi';

export function InlineSelectCell({
  value,
  itemId,
  field,
  options = [],
  allowEmpty = true,
  emptyLabel = '-- None --',
  placeholder = '--',
  className = '',
  buildPatch,
  onUpdated
}) {
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [optimisticValue, setOptimisticValue] = useState(undefined);

  const displayedValue = optimisticValue !== undefined ? optimisticValue : value;

  const choose = async (val) => {
    const finalVal = val === '' ? null : val;
    if (finalVal === displayedValue) {
      setEditing(false);
      return;
    }
    const basePatch = buildPatch ? buildPatch(finalVal) : { [field]: finalVal };
    setOptimisticValue(finalVal);
    setEditing(false);
    if (onUpdated) onUpdated(itemId, basePatch);
    setSaving(true);
    try {
      const res = await updateItem(itemId, basePatch);
      const serverPatch = { ...basePatch };
      if (res?.min_sell_price !== undefined) serverPatch.min_sell_price = res.min_sell_price;
      if (res?.suggested_list_price !== undefined) serverPatch.suggested_list_price = res.suggested_list_price;
      if (res?.days_on_market !== undefined) serverPatch.days_on_market = res.days_on_market;
      if (onUpdated) onUpdated(itemId, serverPatch);
    } catch (e) {
      console.error('Error updating select field:', e);
      setOptimisticValue(undefined);
      if (onUpdated) onUpdated(itemId, { [field]: value });
    } finally {
      setSaving(false);
      setOptimisticValue(undefined);
    }
  };

  if (editing) {
    const safeOptions = Array.isArray(options) ? options : [];
    return (
      <div className="flex items-center gap-1 w-full min-w-[80px]">
        <select
          autoFocus
          className="w-full bg-slate-900 border border-amber-500 rounded px-1.5 py-0.5 text-xs text-white outline-none"
          value={displayedValue || ''}
          onChange={e => choose(e.target.value)}
          onBlur={() => setEditing(false)}
        >
          {allowEmpty && <option value="">{emptyLabel}</option>}
          {safeOptions.map(opt => {
            const optVal = typeof opt === 'object' && opt !== null ? opt.value : opt;
            const optLbl = typeof opt === 'object' && opt !== null ? opt.label : opt;
            return <option key={optVal} value={optVal}>{optLbl}</option>;
          })}
        </select>
        {saving && <Loader2 className="w-3 h-3 animate-spin text-amber-400 flex-shrink-0" />}
      </div>
    );
  }

  return (
    <div
      onClick={() => setEditing(true)}
      className={`group cursor-pointer flex items-center justify-between gap-1 hover:bg-slate-800/80 rounded px-1 -mx-1 py-0.5 transition-colors ${className}`}
      title="Click to edit"
    >
      <span className={`truncate text-xs ${displayedValue ? 'text-slate-200' : 'text-slate-500'}`}>
        {displayedValue || placeholder}
      </span>
      {saving
        ? <Loader2 className="w-2.5 h-2.5 animate-spin text-amber-400 flex-shrink-0" />
        : <Pencil className="w-2.5 h-2.5 text-slate-500 group-hover:text-amber-400 transition-colors opacity-70 lg:opacity-0 lg:group-hover:opacity-100 flex-shrink-0" />}
    </div>
  );
}
