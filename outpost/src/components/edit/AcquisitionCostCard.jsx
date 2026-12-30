import React from 'react';
import { HelpCircle } from 'lucide-react';
import { fmtCurrency, formatCurrencyInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { SOURCE_VENDORS, computeAddonCost } from '../../utils/itemCategories';
import { PLAIN_ENGLISH_LABELS, PLAIN_ENGLISH_TOOLTIPS } from '../../utils/plainEnglishCopy';
import { DynamicItemFields } from '../forms/DynamicItemFields';

/**
 * AcquisitionCostCard - Single editable home for acquisition, sourcing, landed
 * Item Cost, inline equation strip, and collapsible Post-Acquisition Add-On Costs.
 * Mounted inside the Item Cost & Sourcing section on Pricing (T2).
 */
export function AcquisitionCostCard({
  form,
  item,
  updateField,
  handleFieldEdit,
  ringClass = () => '',
  recentlyAutoFilled,
  activeItemType,
  showMemorabiliaSections = false
}) {
  const isVine = Boolean(form.is_vinescout || item?.is_vinescout);
  const basePrice = parseFloat(form.unit_price) || parseFloat(item?.unit_price) || 0;
  const landedCost = parseFloat(form.true_total_cost) || parseFloat(item?.true_total_cost) || 0;
  const proratedTax = isVine ? 0 : Number(item?.prorated_tax || 0);
  const proratedShip = Number(item?.prorated_shipping || 0);
  const proratedDisc = Number(item?.prorated_discount || 0);
  const proratedNet = proratedTax + proratedShip - proratedDisc;
  const addonTotal = computeAddonCost(form);

  const onFieldEdit = handleFieldEdit || updateField;

  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1">Source Vendor</label>
          <select
            value={form.source_vendor || ''}
            onChange={e => onFieldEdit('source_vendor', e.target.value)}
            className={`input-field text-xs py-2 text-slate-200 ${ringClass('source_vendor')}`}
          >
            <option value="">Select Vendor...</option>
            {SOURCE_VENDORS.map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1">Source Lot / Ref #</label>
          <input
            type="text"
            value={form.source_lot_ref || ''}
            onChange={e => onFieldEdit('source_lot_ref', e.target.value)}
            className={`input-field text-xs py-2 font-mono ${ringClass('source_lot_ref')}`}
            placeholder="e.g. 13638692"
          />
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-slate-300 mb-1 flex items-center gap-1">
            <span>{isVine ? 'Vine Tax Cost Basis ($)' : 'Unit / Hammer Price ($)'}</span>
            {isVine && (
              <span className="text-slate-400 cursor-help" title={PLAIN_ENGLISH_TOOLTIPS.etv}>
                <HelpCircle className="w-3 h-3" />
              </span>
            )}
          </label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 text-xs font-bold pointer-events-none">$</span>
            <input
              type="number"
              step="0.01"
              value={sanitizeNumericInputDisplay(form.unit_price, 2, true)}
              onChange={e => {
                const val = e.target.value;
                updateField('unit_price', val);
                const parsed = parseFloat(val);
                const currentAddons = computeAddonCost(form);
                const autoLanded = !isNaN(parsed)
                  ? Math.max(0, parsed + proratedNet + currentAddons).toFixed(2)
                  : '';
                updateField('true_total_cost', autoLanded);
              }}
              onBlur={e => {
                const formatted = formatCurrencyInput(e.target.value);
                if (formatted !== String(form.unit_price ?? '')) updateField('unit_price', formatted);
              }}
              className="input-field text-xs py-2 pl-7 font-mono font-bold text-white bg-slate-950"
              placeholder="0.00"
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-amber-300 mb-1">
            Total {PLAIN_ENGLISH_LABELS.cogs} ($)
          </label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-amber-500 text-xs font-bold pointer-events-none">$</span>
            <input
              type="number"
              step="0.01"
              value={sanitizeNumericInputDisplay(form.true_total_cost, 2, true)}
              onChange={e => updateField('true_total_cost', e.target.value)}
              onBlur={e => {
                const formatted = formatCurrencyInput(e.target.value);
                if (formatted !== String(form.true_total_cost ?? '')) updateField('true_total_cost', formatted);
              }}
              className="input-field text-xs py-2 pl-7 font-mono font-black text-amber-400 bg-slate-950 border-amber-500/40"
              placeholder="0.00"
            />
          </div>
        </div>
      </div>

      {/* Single compact 1-line equation strip replacing duplicate proration grid + formula bar */}
      <div className="px-3 py-2 rounded-lg bg-slate-950/75 border border-slate-800 flex items-center justify-between flex-wrap gap-2 text-[11px]">
        <div className="flex items-center gap-1.5 flex-wrap font-mono text-slate-300">
          <span className="font-sans font-semibold text-slate-400">{PLAIN_ENGLISH_LABELS.cogs}:</span>
          <span>{fmtCurrency(basePrice)} <span className="text-slate-500">Base</span></span>
          <span className="text-blue-400">+{fmtCurrency(proratedShip)} <span className="text-slate-500">Ship</span></span>
          <span className="text-blue-400">+{fmtCurrency(proratedTax)} <span className="text-slate-500">Tax</span></span>
          {proratedDisc > 0 && (
            <span className="text-emerald-400">-{fmtCurrency(proratedDisc)} <span className="text-slate-500">Disc</span></span>
          )}
          {addonTotal > 0 && (
            <span className="text-amber-300">+{fmtCurrency(addonTotal)} <span className="text-slate-500">Add-ons</span></span>
          )}
          <span className="text-slate-500">=</span>
          <strong className="text-blue-300 font-bold">{fmtCurrency(landedCost)}</strong>
        </div>

        <div className="flex items-center gap-2 flex-wrap text-[10.5px] text-slate-400">
          {item?.invoice_ref && (
            <span className="font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800">
              Inv #{item.invoice_ref}
            </span>
          )}
          {form.purchase_date && (
            <span>Acquired {form.purchase_date.slice(0, 10)}</span>
          )}
        </div>
      </div>

      {/* Collapsible Post-Acquisition Add-On Costs (package specs stay gated in Details) */}
      <DynamicItemFields
        mode="full"
        compact={true}
        hidePackage={true}
        itemType={activeItemType}
        values={form}
        highlightedKeys={recentlyAutoFilled}
        forceShowAddons={showMemorabiliaSections}
        excludeKeys={['upc']}
        onChange={(key, val) => {
          onFieldEdit(key, val);
          if (key === 'addon_auth_cost' || key === 'addon_framing_cost' || key === 'addon_case_cost') {
            const nextAddons = computeAddonCost({ ...form, [key]: val });
            updateField('addon_cost', nextAddons);
            const baseParsed = parseFloat(form.unit_price);
            if (!isNaN(baseParsed)) {
              updateField('true_total_cost', Math.max(0, baseParsed + proratedNet + nextAddons).toFixed(2));
            }
          }
        }}
      />
    </div>
  );
}
