import { MEMORABILIA_CATEGORIES, GENERAL_CATEGORIES } from './itemCategories.js';

/**
 * User Settings Management for TechTrek Outpost
 * Manages column visibility, column widths, and category ordering.
 * Persists immediately to localStorage for snappy UX and syncs to backend.
 */

export const DENSITY_MODES = Object.freeze(['compact', 'comfortable']);
export const DEFAULT_DENSITY = 'compact';

export function sanitizeDensity(val) {
  return val === 'comfortable' ? 'comfortable' : DEFAULT_DENSITY;
}

export const DEFAULT_COLUMNS = [
  { key: 'actions',              label: 'Actions',          defaultVisible: true, minWidth: 150, defaultWidth: 156 },
  { key: 'image',                label: 'Item Photo',       defaultVisible: true, minWidth: 44,  defaultWidth: 44 },
  { key: 'item_name',            label: 'Item / Description', defaultVisible: true, minWidth: 160, defaultWidth: 220 },
  { key: 'status',               label: 'Status',           defaultVisible: true, minWidth: 100, defaultWidth: 120 },
  { key: 'current_list_price',   label: 'List Price',       defaultVisible: true, minWidth: 95,  defaultWidth: 110 },
  { key: 'landed_floor',         label: 'Cost & Break-Even', defaultVisible: true, minWidth: 130, defaultWidth: 150 },
  { key: 'suggested_list_price', label: 'Stored Target List', defaultVisible: false, minWidth: 95, defaultWidth: 110 },
  { key: 'listing_format',       label: 'Format',           defaultVisible: false, minWidth: 90, defaultWidth: 110 },
  { key: 'athlete_person',       label: 'Athlete / Signer', defaultVisible: false, minWidth: 110, defaultWidth: 140 },
  { key: 'category',             label: 'Category',         defaultVisible: false, minWidth: 100, defaultWidth: 120 },
  { key: 'authenticator',        label: 'Authenticator',    defaultVisible: false, minWidth: 100, defaultWidth: 120 },
  { key: 'cert_number',          label: 'Cert #',           defaultVisible: false, minWidth: 90,  defaultWidth: 110 },
  { key: 'color',                label: 'Color',            defaultVisible: false, minWidth: 85,  defaultWidth: 105 },
  { key: 'item_condition',       label: 'Condition',        defaultVisible: false, minWidth: 95,  defaultWidth: 115 },
  { key: 'prep_status',          label: 'Prep Status',      defaultVisible: false, minWidth: 105, defaultWidth: 125 },
  { key: 'framing_status',       label: 'Framing / Case',   defaultVisible: false, minWidth: 105, defaultWidth: 125 },
  { key: 'storage_location',     label: 'Storage Bin',      defaultVisible: false, minWidth: 90,  defaultWidth: 110 },
  { key: 'source_vendor',        label: 'Source Vendor',    defaultVisible: false, minWidth: 105, defaultWidth: 130 },
  { key: 'platform',             label: 'Platform',         defaultVisible: false, minWidth: 90,  defaultWidth: 110 },
  { key: 'quantity',             label: 'Qty',              defaultVisible: false, minWidth: 60,  defaultWidth: 80 },
  { key: 'invoice_ref',          label: 'Invoice Ref',      defaultVisible: false, minWidth: 80,  defaultWidth: 100 },
];

export const DEFAULT_CATEGORIES = Array.from(new Set([
  ...MEMORABILIA_CATEGORIES,
  ...GENERAL_CATEGORIES
]));

export const COLUMN_PRESETS = Object.freeze([
  {
    id: 'compact_pricing',
    label: 'Compact Pricing',
    columns: ['actions', 'image', 'item_name', 'status', 'current_list_price', 'landed_floor']
  },
  {
    id: 'memorabilia_coa',
    label: 'Memorabilia & COA',
    columns: ['actions', 'image', 'item_name', 'status', 'current_list_price', 'landed_floor', 'athlete_person', 'category', 'authenticator', 'cert_number', 'item_condition']
  },
  {
    id: 'prep_warehouse',
    label: 'Prep & Warehouse',
    columns: ['actions', 'image', 'item_name', 'status', 'prep_status', 'framing_status', 'storage_location', 'source_vendor', 'current_list_price', 'landed_floor']
  },
  {
    id: 'all_columns',
    label: 'All Columns',
    columns: DEFAULT_COLUMNS.map(c => c.key)
  }
]);

export const DEFAULT_SALES_COLUMNS = [
  { key: 'sale_date',            label: 'Sale Date',        defaultVisible: true, minWidth: 74,  defaultWidth: 78,  align: 'left' },
  { key: 'item_name',            label: 'Item & Details',   defaultVisible: true, minWidth: 120, defaultWidth: 154, align: 'left' },
  { key: 'platform',             label: 'Platform / Buyer', defaultVisible: true, minWidth: 76,  defaultWidth: 88,  align: 'left' },
  { key: 'gross_sale_price',     label: 'Gross',            defaultVisible: true, minWidth: 66,  defaultWidth: 72,  align: 'right' },
  { key: 'actual_shipping_cost', label: 'Shipping',         defaultVisible: true, minWidth: 60,  defaultWidth: 64,  align: 'right' },
  { key: 'true_total_cost',      label: 'Cost',             defaultVisible: true, minWidth: 60,  defaultWidth: 64,  align: 'right' },
  { key: 'fees_shipping',        label: 'Fees',             defaultVisible: true, minWidth: 62,  defaultWidth: 66,  align: 'right' },
  { key: 'net_proceeds',         label: 'Net Proceeds',     defaultVisible: true, minWidth: 72,  defaultWidth: 80,  align: 'right' },
  { key: 'net_profit',           label: 'Net Profit',       defaultVisible: true, minWidth: 72,  defaultWidth: 80,  align: 'right' },
  { key: 'roi_pct',              label: 'ROI %',            defaultVisible: true, minWidth: 54,  defaultWidth: 58,  align: 'right' },
  { key: 'days_to_sell',         label: 'Days',             defaultVisible: true, minWidth: 44,  defaultWidth: 48,  align: 'right' },
  { key: 'actions',              label: 'Actions',          defaultVisible: true, minWidth: 120, defaultWidth: 128, align: 'center' },
];

export const BUILT_IN_SAVED_VIEWS = Object.freeze([
  { id: 'ready_to_list', label: 'Ready to List', filters: { statusFilter: 'Available', prepStatusFilter: 'Ready to List', sourceTypeFilter: 'All', dataHealthFilter: 'All' } },
  { id: 'not_ready', label: 'Not 6/6 Ready', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'not_ready' } },
  { id: 'missing_cert', label: 'Missing Cert #', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'missing_cert' } },
  { id: 'missing_photo', label: 'Missing Photo', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'missing_photo' } },
  { id: 'stagnant_60', label: 'Stagnant 60d+', filters: { statusFilter: 'Listed', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'All', sortPreset: 'days_listed_desc' } },
  { id: 'paid_only', label: 'Paid Inventory', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'paid', dataHealthFilter: 'All' } },
  { id: 'no_ebay_link', label: 'No eBay Link', filters: { statusFilter: '', prepStatusFilter: 'All', sourceTypeFilter: 'All', dataHealthFilter: 'no_ebay_link' } }
]);

const STORAGE_KEY = 'outpost_user_settings_v1';

function getScopedStorageKey() {
  try {
    const uid = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('outpost_current_user_id') : '';
    return uid ? `${STORAGE_KEY}:${uid}` : STORAGE_KEY;
  } catch {
    return STORAGE_KEY;
  }
}

export function getDefaultSalesWidths() {
  const widths = {};
  DEFAULT_SALES_COLUMNS.forEach(col => { widths[col.key] = col.defaultWidth; });
  return widths;
}

export function getStoredUserSettings() {
  try {
    const raw = localStorage.getItem(getScopedStorageKey()) || localStorage.getItem(STORAGE_KEY);
    if (!raw) return getDefaultUserSettings();
    const parsed = JSON.parse(raw);
    return {
      columnVisibility: parsed.inventoryLayoutV2
        ? { ...getDefaultVisibility(), ...(parsed.columnVisibility || {}) }
        : getDefaultVisibility(),
      inventoryLayoutV2: true,
      columnWidths: { ...getDefaultWidths(), ...(parsed.columnWidths || {}) },
      salesColumnWidths: { ...getDefaultSalesWidths(), ...(parsed.salesColumnWidths || {}) },
      categoryOrder: Array.isArray(parsed.categoryOrder) && parsed.categoryOrder.length > 0
        ? parsed.categoryOrder
        : DEFAULT_CATEGORIES,
      savedViews: Array.isArray(parsed.savedViews) ? parsed.savedViews : [],
      density: sanitizeDensity(parsed.density)
    };
  } catch (e) {
    return getDefaultUserSettings();
  }
}

export function getDefaultVisibility() {
  const vis = {};
  DEFAULT_COLUMNS.forEach(col => { vis[col.key] = col.defaultVisible; });
  return vis;
}

export function getDefaultWidths() {
  const widths = {};
  DEFAULT_COLUMNS.forEach(col => { widths[col.key] = col.defaultWidth; });
  return widths;
}

export function getDefaultUserSettings() {
  return {
    columnVisibility: getDefaultVisibility(),
    columnWidths: getDefaultWidths(),
    salesColumnWidths: getDefaultSalesWidths(),
    categoryOrder: [...DEFAULT_CATEGORIES],
    savedViews: [],
    density: DEFAULT_DENSITY
  };
}

export function saveUserSettings(settings) {
  try {
    const current = getStoredUserSettings();
    const updated = {
      columnVisibility: settings.columnVisibility || current.columnVisibility,
      inventoryLayoutV2: true,
      columnWidths: settings.columnWidths || current.columnWidths,
      salesColumnWidths: settings.salesColumnWidths || current.salesColumnWidths,
      categoryOrder: settings.categoryOrder || current.categoryOrder,
      savedViews: Array.isArray(settings.savedViews) ? settings.savedViews : (current.savedViews || []),
      density: sanitizeDensity(settings.density !== undefined ? settings.density : current.density)
    };
    localStorage.setItem(getScopedStorageKey(), JSON.stringify(updated));

    // Dispatch custom event so open views react instantly
    window.dispatchEvent(new CustomEvent('outpost-settings-updated', { detail: updated }));

    return updated;
  } catch (e) {
    console.error('Failed to save user settings:', e);
    return settings;
  }
}

export function resetColumnWidths() {
  const current = getStoredUserSettings();
  const resetWidths = getDefaultWidths();
  const resetSalesWidths = getDefaultSalesWidths();
  return saveUserSettings({ ...current, columnWidths: resetWidths, salesColumnWidths: resetSalesWidths });
}

export const DEFAULT_FB_PICKUP_AREA = 'Safe public meetup (Local Police Precinct / QuikTrip Safe Place)';

function getFbPickupStorageKey() {
  try {
    const uid = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('outpost_current_user_id') : '';
    return uid ? `outpost_fb_pickup_area:${uid}` : 'outpost_fb_pickup_area';
  } catch {
    return 'outpost_fb_pickup_area';
  }
}

export function getFbPickupArea() {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_FB_PICKUP_AREA;
    return localStorage.getItem(getFbPickupStorageKey()) || localStorage.getItem('outpost_fb_pickup_area') || DEFAULT_FB_PICKUP_AREA;
  } catch {
    return DEFAULT_FB_PICKUP_AREA;
  }
}

export function setFbPickupArea(area) {
  const clean = String(area || '').trim() || DEFAULT_FB_PICKUP_AREA;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(getFbPickupStorageKey(), clean);
    }
  } catch (_) {}
  return clean;
}


