import React, { useId } from 'react';
import { Package, DollarSign, Layers } from 'lucide-react';
import { formatCurrencyInput, formatDecimalInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { GuidedFixBanner } from '../edit/GuidedFixBanner';
import {
  ITEM_TYPE_PROFILES,
  PREP_STATUSES,
  SOURCE_VENDORS,
  FRAMING_STATUSES,
  OPTION_LISTS_BY_KEY,
  getSchemaFieldsForType,
  computeAddonCost
} from '../../utils/itemCategories';

const INTAKE_FIELD_KEYS = new Set([
  'upc',
  'weight_oz',
  'size',
  'jersey_style',
  'framing_status',
  'inscription',
  'team_or_band'
]);

const PROFILE_SPECIFIC_GROUP_IDS = new Set([
  'apparel',
  'gear',
  'instrument',
  'media',
  'photo',
  'card',
  'comic',
  'provenance',
  'collectible',
  'retail'
]);

/**
 * Schema-driven dynamic field group renderer shared across intake, batch review,
 * and full item detail forms.
 *
 * @param {{
 *   mode?: 'intake' | 'profile' | 'full' | 'batch_defaults',
 *   itemType?: string,
 *   values?: object,
 *   onChange: (key: string, value: any) => void,
 *   excludeKeys?: string[],
 *   highlightedKeys?: Set<string> | string[],
 *   forceShowAddons?: boolean
 * }} props
 */
export function DynamicItemFields({
  mode = 'full',
  itemType = 'general_resale_merchandise',
  values = {},
  onChange,
  excludeKeys = [],
  highlightedKeys,
  forceShowAddons = false,
  activeFixGuide = null,
  onDismissFixGuide,
  onBackToReadiness,
  hidePackage = false,
  hideAddons = false,
  compact = false
}) {
  const uid = useId();
  const excluded = new Set(excludeKeys);
  const highlighted = highlightedKeys instanceof Set
    ? highlightedKeys
    : new Set(Array.isArray(highlightedKeys) ? highlightedKeys : []);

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

  const ringClass = (key) => (
    highlighted.has(key)
      ? 'ring-2 ring-amber-400/70 border-amber-400/70 bg-amber-500/5 transition-all'
      : ''
  );

  if (mode === 'profile') {
    const profileGroups = groups.filter(g => PROFILE_SPECIFIC_GROUP_IDS.has(g.id));
    if (profileGroups.length === 0) return null;

    return (
      <div className="space-y-3">
        {profileGroups.map(group => {
          const visibleFields = group.fields.filter(f => !excluded.has(f.key));
          if (visibleFields.length === 0) return null;

          return (
            <div key={group.id} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {visibleFields.map(f => {
                const options = f.optionsKey ? (OPTION_LISTS_BY_KEY[f.optionsKey] || []) : [];
                const isFull = f.colSpan === 'full' || f.input === 'textarea';
                const colClass = isFull ? 'sm:col-span-2 lg:col-span-3' : '';

                if (f.input === 'checkbox') {
                  return (
                    <div key={f.key} className={`flex items-end pb-1 ${colClass}`}>
                      <label className={`inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer min-h-[36px] px-2.5 rounded-lg border border-slate-800 bg-slate-950/60 w-full ${ringClass(f.key)}`}>
                        <input
                          type="checkbox"
                          checked={Boolean(values[f.key])}
                          onChange={e => onChange(f.key, e.target.checked)}
                          className="rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-amber-500"
                        />
                        <span className="font-medium">{f.label}</span>
                        {highlighted.has(f.key) && (
                          <span className="ml-auto text-[9px] font-bold uppercase text-amber-300">Auto</span>
                        )}
                      </label>
                    </div>
                  );
                }

                if (f.input === 'select' && options.length > 0) {
                  return (
                    <div key={f.key} className={colClass}>
                      <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300 mb-1">
                        <span>{f.label}</span>
                        {highlighted.has(f.key) && <span className="text-[9px] font-bold uppercase text-amber-400">Auto-filled</span>}
                      </label>
                      <select
                        value={values[f.key] || ''}
                        onChange={e => onChange(f.key, e.target.value)}
                        className={`input-field text-xs text-slate-200 ${ringClass(f.key)}`}
                      >
                        <option value="">Select {f.label}...</option>
                        {options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                        {values[f.key] && !options.includes(values[f.key]) && (
                          <option value={values[f.key]}>{values[f.key]}</option>
                        )}
                      </select>
                    </div>
                  );
                }

                if (f.input === 'textarea') {
                  return (
                    <div key={f.key} className={colClass}>
                      <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300 mb-1">
                        <span>{f.label}</span>
                        {highlighted.has(f.key) && <span className="text-[9px] font-bold uppercase text-amber-400">Auto-filled</span>}
                      </label>
                      <textarea
                        rows={2}
                        value={values[f.key] ?? ''}
                        onChange={e => onChange(f.key, e.target.value)}
                        className={`input-field text-xs font-mono ${ringClass(f.key)}`}
                        placeholder={f.placeholder || f.label}
                      />
                    </div>
                  );
                }

                const listId = (f.input === 'datalist' && options.length > 0) ? `${uid}-${f.key}` : undefined;
                return (
                  <div key={f.key} className={colClass}>
                    <label className="flex items-center justify-between text-[11px] font-semibold text-slate-300 mb-1">
                      <span>{f.label}</span>
                      {highlighted.has(f.key) && <span className="text-[9px] font-bold uppercase text-amber-400">Auto-filled</span>}
                    </label>
                    <input
                      type={f.input === 'number' ? 'number' : 'text'}
                      step={f.input === 'number' ? '0.01' : undefined}
                      min={f.input === 'number' ? '0' : undefined}
                      list={listId}
                      value={values[f.key] ?? ''}
                      onChange={e => onChange(f.key, e.target.value)}
                      className={`input-field text-xs ${f.key === 'upc' ? 'font-mono' : ''} ${ringClass(f.key)}`}
                      placeholder={f.placeholder || f.label}
                    />
                    {listId && (
                      <datalist id={listId}>
                        {options.map(opt => <option key={opt} value={opt} />)}
                      </datalist>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    );
  }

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
          {intakeFields.slice(0, 3).map(f => {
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
            if (f.optionsKey && f.input === 'select') {
              const opts = OPTION_LISTS_BY_KEY[f.optionsKey] || [];
              return (
                <div key={f.key} className="col-span-12 sm:col-span-4">
                  <select
                    className="input-field text-sm"
                    value={values[f.key] || ''}
                    onChange={e => onChange(f.key, e.target.value)}
                  >
                    <option value="">{f.label} (optional)</option>
                    {opts.map(opt => <option key={opt} value={opt}>{opt}</option>)}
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

  // mode === 'full' (Package Dimensions & Post-Acquisition Add-On Costs)
  const showUpc = !profile.isMemorabilia && !excluded.has('upc');
  const addonTotal = computeAddonCost(values);
  const showAddons = !hideAddons && (profile.isMemorabilia || forceShowAddons || addonTotal > 0);
  const showPackage = !hidePackage;

  if (!showPackage && !showAddons) return null;

  const pkgAnchorActive = activeFixGuide?.anchorId === 'fix-anchor-package-specs';

  return (
    <div className="space-y-4">
      {showPackage && (
      <div
        data-fix-anchor="fix-anchor-package-specs"
        className={`${compact ? 'space-y-2 rounded-lg' : 'p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3'} ${
          pkgAnchorActive ? 'ring-2 ring-amber-400/90 border-amber-400/80 shadow-lg shadow-amber-500/15 transition-all' : ''
        }`}
      >
        <GuidedFixBanner
          guide={activeFixGuide}
          anchorId="fix-anchor-package-specs"
          onDismiss={onDismissFixGuide}
          onBackToReadiness={onBackToReadiness}
        />
        {!compact && (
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
        )}

        <div className={`grid grid-cols-2 sm:grid-cols-4 ${showUpc ? 'lg:grid-cols-5' : ''} gap-3`}>
          {showUpc && (
            <div className="col-span-2 sm:col-span-1">
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">UPC / EAN</label>
              <input
                type="text"
                value={values.upc || ''}
                onChange={e => onChange('upc', e.target.value)}
                className={`input-field text-xs font-mono ${ringClass('upc')}`}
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
              data-fix-focus="true"
              value={sanitizeNumericInputDisplay(values.weight_oz, 2, false)}
              onChange={e => onChange('weight_oz', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(values.weight_oz ?? '')) onChange('weight_oz', formatted);
              }}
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
              value={sanitizeNumericInputDisplay(values.pkg_length_in, 2, false)}
              onChange={e => onChange('pkg_length_in', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(values.pkg_length_in ?? '')) onChange('pkg_length_in', formatted);
              }}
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
              value={sanitizeNumericInputDisplay(values.pkg_width_in, 2, false)}
              onChange={e => onChange('pkg_width_in', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(values.pkg_width_in ?? '')) onChange('pkg_width_in', formatted);
              }}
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
              value={sanitizeNumericInputDisplay(values.pkg_height_in, 2, false)}
              onChange={e => onChange('pkg_height_in', e.target.value)}
              onBlur={e => {
                const formatted = formatDecimalInput(e.target.value, 2);
                if (formatted !== String(values.pkg_height_in ?? '')) onChange('pkg_height_in', formatted);
              }}
              className="input-field text-xs font-mono"
              placeholder="H"
            />
          </div>
        </div>
      </div>
      )}

      {showAddons && (
        <details open={addonTotal > 0 || !compact} className={compact ? 'rounded-lg bg-slate-950/60 border border-slate-800/80 px-3 py-2' : 'p-4 rounded-xl bg-slate-900/80 border border-slate-800 space-y-3'}>
          <summary className="flex items-center justify-between flex-wrap gap-2 cursor-pointer select-none list-none">
            <div className="flex items-center gap-2">
              <DollarSign className="w-3.5 h-3.5 text-amber-400" />
              <span className="text-[11px] font-bold text-white uppercase tracking-wider">
                Post-Acquisition Add-On Costs
              </span>
            </div>
            <span className="text-[11px] font-mono font-bold text-amber-300">
              Total Add-Ons: ${addonTotal.toFixed(2)}
            </span>
          </summary>

          <div className="pt-2.5 mt-2 border-t border-slate-800 space-y-2.5">

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-semibold text-slate-300 mb-1">Authentication Fee ($)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={sanitizeNumericInputDisplay(values.addon_auth_cost, 2, true)}
                onChange={e => onChange('addon_auth_cost', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(values.addon_auth_cost ?? '')) onChange('addon_auth_cost', formatted);
                }}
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
                value={sanitizeNumericInputDisplay(values.addon_framing_cost, 2, true)}
                onChange={e => onChange('addon_framing_cost', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(values.addon_framing_cost ?? '')) onChange('addon_framing_cost', formatted);
                }}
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
                value={sanitizeNumericInputDisplay(values.addon_case_cost, 2, true)}
                onChange={e => onChange('addon_case_cost', e.target.value)}
                onBlur={e => {
                  const formatted = formatCurrencyInput(e.target.value);
                  if (formatted !== String(values.addon_case_cost ?? '')) onChange('addon_case_cost', formatted);
                }}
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
        </details>
      )}
    </div>
  );
}
