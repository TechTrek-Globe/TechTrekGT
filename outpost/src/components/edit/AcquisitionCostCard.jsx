import React, { useState } from 'react';
import { Receipt, ChevronDown, ChevronUp } from 'lucide-react';
import { fmtCurrency, formatCurrencyInput, sanitizeNumericInputDisplay } from '../../utils/formulaPreview';
import { SOURCE_VENDORS, computeAddonCost } from '../../utils/itemCategories';
import { DynamicItemFields } from '../forms/DynamicItemFields';

/**
 * AcquisitionCostCard - Editable acquisition, sourcing, landed COGS, proration
 * breakdown, and Post-Acquisition Add-On Costs. Mounted inside Pillar 2 on the
 * Pricing & Profit tab so acquisition inputs live in one single place.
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
  const [showMobileProration, setShowMobileProration] = useState(false);

  const isVine = Boolean(form.is_vinescout || item?.is_vinescout);
  const proratedTax = isVine ? 0 : Number(item?.prorated_tax || 0);
  const proratedShip = Number(item?.prorated_shipping || 0);
  const proratedDisc = Number(item?.prorated_discount || 0);
  const proratedNet = proratedTax + proratedShip - proratedDisc;

  const onFieldEdit = handleFieldEdit || updateField;

  return (
    <div className="space-y-3.5">
      <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap border-b border-slate-800 pb-2">
          <div className="flex items-center gap-2">
            <Receipt className="w-4 h-4 text-emerald-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Acquisition, Sourcing &amp; Landed Cost (COGS)
            </span>
          </div>
          {item?.invoice_ref && (
            <span className="text-[10px] font-mono text-slate-400">
              Invoice: {item.invoice_ref}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">Source Vendor</label>
            <select
              value={form.source_vendor || ''}
              onChange={e => onFieldEdit('source_vendor', e.target.value)}
              className={`input-field text-xs text-slate-200 ${ringClass('source_vendor')}`}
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
              className={`input-field text-xs font-mono ${ringClass('source_lot_ref')}`}
              placeholder="e.g. 13638692"
            />
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-slate-300 mb-1">
              {isVine ? 'Vine Tax Cost Basis ($)' : 'Unit / Hammer Price ($)'}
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
                className="input-field text-xs pl-7 font-mono font-bold text-white bg-slate-950"
                placeholder="0.00"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-amber-300 mb-1">Total Landed COGS ($)</label>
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
                className="input-field text-xs pl-7 font-mono font-black text-amber-400 bg-slate-950 border-amber-500/40"
                placeholder="0.00"
              />
            </div>
          </div>
        </div>

        {/* Mobile collapsed summary pill for Prorated Breakdown */}
        <button
          type="button"
          onClick={() => setShowMobileProration(v => !v)}
          className="sm:hidden w-full flex items-center justify-between px-3 py-2 min-h-[36px] rounded-lg bg-slate-950/70 border border-slate-800 text-xs text-slate-300 cursor-pointer"
        >
          <span>Prorated Breakdown (Net: {proratedNet < 0 ? `-${fmtCurrency(Math.abs(proratedNet))}` : `+${fmtCurrency(proratedNet)}`})</span>
          {showMobileProration ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>

        <div className={`${showMobileProration ? 'grid' : 'hidden sm:grid'} grid-cols-2 sm:grid-cols-4 gap-2 text-xs`}>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Tax</span>
            <span className="text-xs font-semibold text-slate-200">{fmtCurrency(proratedTax)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Shipping</span>
            <span className="text-xs font-semibold text-slate-200">{fmtCurrency(proratedShip)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Prorated Discount</span>
            <span className="text-xs font-semibold text-emerald-400">-{fmtCurrency(proratedDisc)}</span>
          </div>
          <div className="bg-slate-950/70 p-2 rounded-lg border border-slate-800/80">
            <span className="text-[10px] text-slate-400 block">Net Proration</span>
            <span className={`text-xs font-bold ${proratedNet < 0 ? 'text-emerald-400' : 'text-amber-300'}`}>
              {proratedNet < 0 ? `-${fmtCurrency(Math.abs(proratedNet))}` : `+${fmtCurrency(proratedNet)}`}
            </span>
          </div>
        </div>
      </div>

      {/* Post-Acquisition Add-On Costs (package specs stay gated in Details) */}
      <DynamicItemFields
        mode="full"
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
