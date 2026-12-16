import React, { useState } from 'react';
import { Bookmark, Plus, X } from 'lucide-react';
import { BUILT_IN_SAVED_VIEWS, saveUserSettings } from '../../utils/userSettings';

export function SavedViewsBar({
  userSettings,
  setUserSettings,
  currentFilters,
  onApplyView
}) {
  const [adding, setAdding] = useState(false);
  const [viewName, setViewName] = useState('');
  const [activeViewId, setActiveViewId] = useState('');

  const customViews = Array.isArray(userSettings?.savedViews) ? userSettings.savedViews : [];

  const handleResetAll = () => {
    setActiveViewId('');
    if (onApplyView) {
      onApplyView({
        statusFilter: '',
        prepStatusFilter: 'All',
        sourceTypeFilter: 'All',
        dataHealthFilter: 'All',
        sortPreset: 'default'
      });
    }
  };

  const handleApply = (view) => {
    if (activeViewId === view.id) {
      handleResetAll();
      return;
    }
    setActiveViewId(view.id);
    if (onApplyView) onApplyView(view.filters || {});
  };

  const handleSaveCurrent = (e) => {
    e.preventDefault();
    const label = viewName.trim();
    if (!label) return;
    const nextView = {
      id: `view-${Date.now()}`,
      label: label.slice(0, 40),
      filters: { ...currentFilters }
    };
    const nextViews = [...customViews, nextView];
    const updated = saveUserSettings({ ...userSettings, savedViews: nextViews });
    if (setUserSettings) setUserSettings(updated);
    setViewName('');
    setAdding(false);
    setActiveViewId(nextView.id);
  };

  const handleDeleteCustom = (id, e) => {
    e.stopPropagation();
    const nextViews = customViews.filter(v => v.id !== id);
    const updated = saveUserSettings({ ...userSettings, savedViews: nextViews });
    if (setUserSettings) setUserSettings(updated);
    if (activeViewId === id) setActiveViewId('');
  };

  return (
    <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 flex-shrink-0">
      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1 flex-shrink-0 pr-1">
        <Bookmark className="w-3 h-3 text-amber-400" /> Views:
      </span>
      <button
        type="button"
        onClick={handleResetAll}
        className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap transition-colors ${
          !activeViewId
            ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
            : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
        }`}
      >
        All
      </button>
      {BUILT_IN_SAVED_VIEWS.map(v => (
        <button
          key={v.id}
          type="button"
          onClick={() => handleApply(v)}
          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap transition-colors ${
            activeViewId === v.id
              ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
              : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
          }`}
        >
          {v.label}
        </button>
      ))}
      {customViews.map(v => (
        <div
          key={v.id}
          onClick={() => handleApply(v)}
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap cursor-pointer transition-colors ${
            activeViewId === v.id
              ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300'
              : 'bg-slate-900/70 border-slate-700/80 text-slate-300 hover:border-slate-600'
          }`}
        >
          <span>{v.label}</span>
          <button
            type="button"
            onClick={(e) => handleDeleteCustom(v.id, e)}
            className="text-slate-500 hover:text-red-400"
            title="Remove saved view"
          >
            <X className="w-2.5 h-2.5" />
          </button>
        </div>
      ))}
      {adding ? (
        <form onSubmit={handleSaveCurrent} className="inline-flex items-center gap-1 flex-shrink-0">
          <input
            type="text"
            autoFocus
            value={viewName}
            onChange={(e) => setViewName(e.target.value)}
            placeholder="View name..."
            className="bg-slate-950 border border-amber-500/50 rounded-full px-2.5 py-0.5 text-[11px] text-white w-28 outline-none"
          />
          <button type="submit" className="px-2 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold">
            Save
          </button>
          <button type="button" onClick={() => setAdding(false)} className="text-slate-500 hover:text-slate-300 p-0.5">
            <X className="w-3 h-3" />
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="px-2 py-0.5 rounded-full text-[11px] font-semibold border border-dashed border-slate-700 text-slate-400 hover:text-amber-300 hover:border-amber-500/40 whitespace-nowrap inline-flex items-center gap-1"
        >
          <Plus className="w-3 h-3" /> Save View
        </button>
      )}
    </div>
  );
}
