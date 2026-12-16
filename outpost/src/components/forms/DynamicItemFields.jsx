import React from 'react';
import { Package, DollarSign, Layers } from 'lucide-react';
import {
  ITEM_TYPE_PROFILES,
  PREP_STATUSES,
  SOURCE_VENDORS,
  FRAMING_STATUSES,
  getSchemaFieldsForType,
  computeAddonCost
} from '../../utils/itemCategories';

const INTAKE_FIELD_KEYS = new Set([
  'upc',
  'weight_oz',
  'framing_status',
  'inscription',
  'team_or_band'
]);

/**
 * Schema-driven dynamic field group renderer shared across intake, batch review,
 * and full item detail forms.
 *
 * @param {{
 *   mode?: 'intake' | 'full' | 'batch_defaults',
 *   itemType?: string,
 *   values?: object,
 *   onChange: (key: string, value: any) => void,
 *   excludeKeys?: string[]
 * }} props
 */
export function DynamicItemFields({
  mode = 'full',
  itemType = 'general_resale_merchandise',
  values = {},
  onChange,
  excludeKeys = []
}) {
  const excluded = new Set(excludeKeys);

  if (mode === 'batch_defaults') {
    return (
      <div className="p-3 rounded-xl bg-slate-900/70 border border-slate-800 grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
            Batch Source Vendor
          </label>
          <select
            value={values.source_vendor || ''}
            onChange={e => onChange('source_vendor', e.target.value)}
            className="input-field text-xs text-slate-200"
          >
            <option value="">Auto-detect per invoice</option>
            {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
            Default Storage Bin
          </label>
          <input
            type="text"
            value={values.storage_location || ''}
            onChange={e => onChange('storage_location', e.target.value)}
            className="input-field text-xs font-mono text-slate-200"
            placeholder="e.g. Rack A-2"
          />
        </div>
        <div>
          <label className="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">
            Default Prep Status
          </label>
          <select
            value={values.prep_status || 'Ready'}
            onChange={e => onChange('prep_status', e.target.value)}
            className="input-field text-xs text-slate-200"
          >
            {PREP_STATUSES.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
      </div>
    );
  }

  const groups = getSchemaFieldsForType(itemType);
  const profile = ITEM_TYPE_PROFILES[itemType] || ITEM_TYPE_PROFILES.general_resale_merchandise;

  if (mode === 'intake') {
    const intakeFields = [];
    const seen = new Set();
    for (const group of groups) {
      for (const f of group.fields) {
        if (!INTAKE_FIELD_KEYS.has(f.key) || excluded.has(f.key) || seen.has(f.key)) continue;
        seen.add(f.key);
        intakeFields.push(f);
      }
    }
    if (intakeFields.length === 0) return null;

    return (
      <div className="col-span-12 pt-1.5 border-t border-slate-800/60">
        <div className="flex items-center gap-1.5 mb-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">
          <Layers className="w-3 h-3 text-amber-400" />
          <span>{profile.label} Details</span>
        </div>
        <div className="grid grid-cols-12 gap-2.5">
          {intakeFields.map(f => {
            if (f.key === 'framing_status') {
              return (
                <div key={f.key} className="col-span-12 sm:col-span-4">
                  <select
                    className="input-field text-sm"
                    value={values.framing_status || ''}
                    onChange={e => onChange('framing_status', e.target.value)}
                  >
                    <option value="">Display / Framing (optional)</option>
                    {FRAMING_STATUSES.map(fs => <option key={fs} value={fs}>{fs}</option>)}
                  </select>
                </div>
              );
            }
            return (
              <div key={f.key} className="col-span-12 sm:col-span-4">
                <input
                  type={f.input === 'number' ? 'number' : 'text'}
                  step={f.input === 'number' ? '0.1' : undefined}
                  min={f.input === 'number' ? '0' : undefined}
                  className="input-field text-sm"
                  placeholder={f.label}
                  value={values[f.key] ?? ''}
                  onChange={e => onChange(f.key, e.target.value)}
                />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // mode === 'full'
  const showUpc = !profile.isMemorabilia;
  const showAddons = profile.isMemorabilia;
  const addonTotal = computeAddonCost(values);

  return (
    <div className="space-y-4">
      <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2 border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Package className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Package Dimensions &amp; Shipping Specs
            </span>
          </div>
          <span className="text-[10px] text-slate-400">
            Profile: {profile.label}
          </span>
        </div>

        <div className={`grid grid-cols-2 sm:grid-cols-4 ${showUpc ? 'lg:grid-cols-5' : ''} gap-3`}>
          {showUpc && (
            <div className="col-span-2 sm:col-span-1">
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">UPC / EAN</label>
              <input
                type="text"
                value={values.upc || ''}
                onChange={e => onChange('upc', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="e.g. 012345678905"
              />
            </div>
          )}
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Weight (oz)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              value={values.weight_oz ?? ''}
              onChange={e => onChange('weight_oz', e.target.value)}
              className="input-field text-xs font-mono"
              placeholder="e.g. 16"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Length (in)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              value={values.pkg_length_in ?? ''}
              onChange={e => onChange('pkg_length_in', e.target.value)}
              className="input-field text-xs font-mono"
              placeholder="L"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Width (in)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              value={values.pkg_width_in ?? ''}
              onChange={e => onChange('pkg_width_in', e.target.value)}
              className="input-field text-xs font-mono"
              placeholder="W"
            />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Height (in)</label>
            <input
              type="number"
              step="0.1"
              min="0"
              value={values.pkg_height_in ?? ''}
              onChange={e => onChange('pkg_height_in', e.target.value)}
              className="input-field text-xs font-mono"
              placeholder="H"
            />
          </div>
        </div>
      </div>

      {showAddons && (
        <div className="p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2 border-b border-slate-800 pb-2">
            <div className="flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-amber-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">
                Post-Acquisition Add-On Costs
              </span>
            </div>
            <span className="text-[11px] font-mono font-bold text-amber-300">
              Total Add-Ons: ${addonTotal.toFixed(2)}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Authentication Fee ($)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={values.addon_auth_cost ?? ''}
                onChange={e => onChange('addon_auth_cost', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="0.00"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Framing Cost ($)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={values.addon_framing_cost ?? ''}
                onChange={e => onChange('addon_framing_cost', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="0.00"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Case / Supplies ($)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={values.addon_case_cost ?? ''}
                onChange={e => onChange('addon_case_cost', e.target.value)}
                className="input-field text-xs font-mono"
                placeholder="0.00"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Add-On Cost Notes</label>
            <input
              type="text"
              value={values.addon_notes || ''}
              onChange={e => onChange('addon_notes', e.target.value)}
              className="input-field text-xs"
              placeholder="e.g. JSA mail-in submission + UV jersey display case"
            />
          </div>
        </div>
      )}
    </div>
  );
}
