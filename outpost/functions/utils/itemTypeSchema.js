/**
 * Item Type Schema Registry for TechTrek Outpost.
 * Pure ESM (no env, DOM, or Node built-ins) so Cloudflare Workers and Vite client
 * code can import it directly. Do not import other app modules here.
 */

export const ITEM_TYPES = Object.freeze({
  AUTOGRAPHED_APPAREL: 'autographed_apparel',
  AUTOGRAPHED_SPORTS_EQUIPMENT: 'autographed_sports_equipment',
  AUTOGRAPHED_MUSIC_INSTRUMENT: 'autographed_music_instrument',
  AUTOGRAPHED_MUSIC_MEDIA: 'autographed_music_media',
  AUTOGRAPHED_PHOTO_PRINT: 'autographed_photo_print',
  TRADING_CARD_SLAB: 'trading_card_slab',
  AMAZON_VINE_RETAIL: 'amazon_vine_retail',
  GENERAL_RESALE: 'general_resale_merchandise'
});

export const ITEM_TYPE_IDS = Object.freeze(Object.values(ITEM_TYPES));

/** Extra attribute keys introduced by Phase 2 (merged into CLIENT_SETTABLE_ATTR_KEYS). */
export const PHASE2_ATTR_KEYS = Object.freeze([
  'upc',
  'weight_oz',
  'pkg_length_in',
  'pkg_width_in',
  'pkg_height_in',
  'addon_auth_cost',
  'addon_framing_cost',
  'addon_case_cost',
  'addon_notes'
]);

const NUMERIC_ATTR_KEYS = new Set([
  'weight_oz', 'pkg_length_in', 'pkg_width_in', 'pkg_height_in',
  'addon_auth_cost', 'addon_framing_cost', 'addon_case_cost'
]);
const MAX_ATTR_STRING_LENGTH = 500;
const MAX_NUMERIC_ATTR = 100000;

/** Field definitions shared by every profile. */
export const FIELD_DEFS = Object.freeze({
  athlete_person: { label: 'Signer / Subject', input: 'text', scope: 'column' },
  team_or_band: { label: 'Team / Band', input: 'text', scope: 'attr' },
  sport_genre: { label: 'Sport / Genre', input: 'text', scope: 'column' },
  inscription: { label: 'Inscription', input: 'text', scope: 'attr' },
  jersey_style: { label: 'Jersey Style', input: 'text', scope: 'attr' },
  size: { label: 'Size', input: 'text', scope: 'attr' },
  colorway: { label: 'Colorway', input: 'text', scope: 'attr' },
  jersey_number: { label: 'Jersey Number', input: 'text', scope: 'attr' },
  brand: { label: 'Brand', input: 'text', scope: 'attr' },
  model: { label: 'Model', input: 'text', scope: 'attr' },
  upc: { label: 'UPC', input: 'text', scope: 'attr' },
  color: { label: 'Color', input: 'text', scope: 'attr' },
  dimensions: { label: 'Dimensions', input: 'text', scope: 'attr' },
  equipment_model: { label: 'Equipment Model', input: 'text', scope: 'attr' },
  signature_location: { label: 'Signature Location', input: 'text', scope: 'attr' },
  ink_color: { label: 'Ink Color', input: 'text', scope: 'attr' },
  case_included: { label: 'Case Included', input: 'text', scope: 'attr' },
  guitar_type: { label: 'Instrument Type', input: 'text', scope: 'attr' },
  signed_surface: { label: 'Signed Surface', input: 'text', scope: 'attr' },
  instrument_finish: { label: 'Finish', input: 'text', scope: 'attr' },
  media_format: { label: 'Media Format', input: 'text', scope: 'attr' },
  album_title: { label: 'Album Title', input: 'text', scope: 'attr' },
  photo_finish: { label: 'Photo Finish', input: 'text', scope: 'attr' },
  card_year: { label: 'Card Year', input: 'text', scope: 'attr' },
  card_set: { label: 'Card Set', input: 'text', scope: 'attr' },
  card_number: { label: 'Card Number', input: 'text', scope: 'attr' },
  parallel_serial: { label: 'Parallel / Serial', input: 'text', scope: 'attr' },
  card_grade: { label: 'Card Grade', input: 'text', scope: 'attr' },
  auto_grade: { label: 'Auto Grade', input: 'text', scope: 'attr' },
  authenticator: { label: 'Authenticator', input: 'text', scope: 'column' },
  auth_type: { label: 'Auth Type', input: 'text', scope: 'column' },
  cert_number: { label: 'Cert #', input: 'text', scope: 'column' },
  framing_status: { label: 'Framing / Display', input: 'text', scope: 'column' },
  frame_dimensions: { label: 'Frame Dimensions', input: 'text', scope: 'attr' },
  asin: { label: 'ASIN', input: 'text', scope: 'attr' },
  order_id: { label: 'Order ID', input: 'text', scope: 'attr' },
  etv: { label: 'ETV ($)', input: 'number', scope: 'attr' },
  tax_cost: { label: 'Tax Cost ($)', input: 'number', scope: 'attr' },
  item_condition: { label: 'Condition', input: 'text', scope: 'column' },
  condition_notes: { label: 'Condition Notes', input: 'text', scope: 'column' },
  prep_status: { label: 'Prep Status', input: 'text', scope: 'column' },
  storage_location: { label: 'Storage Location', input: 'text', scope: 'column' },
  weight_oz: { label: 'Weight (oz)', input: 'number', scope: 'attr' },
  pkg_length_in: { label: 'Pkg Length (in)', input: 'number', scope: 'attr' },
  pkg_width_in: { label: 'Pkg Width (in)', input: 'number', scope: 'attr' },
  pkg_height_in: { label: 'Pkg Height (in)', input: 'number', scope: 'attr' },
  addon_auth_cost: { label: 'Authentication Cost ($)', input: 'number', scope: 'attr' },
  addon_framing_cost: { label: 'Framing Cost ($)', input: 'number', scope: 'attr' },
  addon_case_cost: { label: 'Case / Display Cost ($)', input: 'number', scope: 'attr' },
  addon_notes: { label: 'Add-on Notes', input: 'text', scope: 'attr' }
});

const SUBJECT = { id: 'subject', label: 'Subject', fields: ['athlete_person', 'team_or_band', 'sport_genre', 'inscription'] };
const COA = { id: 'coa', label: 'Authentication', fields: ['authenticator', 'auth_type', 'cert_number'] };
const PREP = { id: 'prep', label: 'Condition & Storage', fields: ['item_condition', 'condition_notes', 'prep_status', 'storage_location'] };
const SHIPPING = { id: 'shipping', label: 'Package', fields: ['weight_oz', 'pkg_length_in', 'pkg_width_in', 'pkg_height_in'] };
const ADDONS = { id: 'addons', label: 'Add-on Costs', fields: ['addon_auth_cost', 'addon_framing_cost', 'addon_case_cost', 'addon_notes'] };
const DISPLAY = { id: 'display', label: 'Display', fields: ['framing_status', 'frame_dimensions'] };

export const ITEM_TYPE_PROFILES = Object.freeze({
  autographed_apparel: {
    id: 'autographed_apparel',
    label: 'Autographed Apparel',
    isMemorabilia: true,
    categories: ['Jersey', 'Hat / Cap'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'apparel', label: 'Apparel', fields: ['jersey_style', 'size', 'colorway', 'jersey_number', 'brand'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_sports_equipment: {
    id: 'autographed_sports_equipment',
    label: 'Autographed Sports Equipment',
    isMemorabilia: true,
    categories: ['Baseball', 'Football', 'Basketball', 'Helmet', 'Mini Helmet', 'Bat', 'Puck', 'Glove', 'Mask'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'gear', label: 'Gear', fields: ['equipment_model', 'brand', 'signature_location', 'ink_color', 'case_included'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_music_instrument: {
    id: 'autographed_music_instrument',
    label: 'Autographed Music Instrument',
    isMemorabilia: true,
    categories: ['Guitar', 'Pickguard', 'Drumhead', 'Drum Stick'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'instrument', label: 'Instrument', fields: ['guitar_type', 'signed_surface', 'instrument_finish', 'ink_color', 'brand'] },
      COA, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_music_media: {
    id: 'autographed_music_media',
    label: 'Autographed Music Media',
    isMemorabilia: true,
    categories: ['CD / Vinyl', 'Album Flat'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'media', label: 'Media', fields: ['media_format', 'album_title', 'signed_surface', 'ink_color'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_photo_print: {
    id: 'autographed_photo_print',
    label: 'Autographed Photo / Print',
    isMemorabilia: true,
    categories: ['Photo', 'Framed Photo', 'Poster', 'Other Memorabilia', 'Memorabilia'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'photo', label: 'Photo', fields: ['dimensions', 'photo_finish', 'ink_color'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  trading_card_slab: {
    id: 'trading_card_slab',
    label: 'Trading Card / Slab',
    isMemorabilia: true,
    categories: ['Card'],
    defaultAuthenticator: '',
    groups: [
      { id: 'subject', label: 'Subject', fields: ['athlete_person', 'team_or_band', 'sport_genre'] },
      { id: 'card', label: 'Card', fields: ['card_year', 'card_set', 'card_number', 'parallel_serial', 'card_grade', 'auto_grade'] },
      { id: 'coa', label: 'Grading / Authentication', fields: ['authenticator', 'cert_number'] },
      PREP, SHIPPING, ADDONS
    ]
  },
  amazon_vine_retail: {
    id: 'amazon_vine_retail',
    label: 'Amazon / Vine Retail',
    isMemorabilia: false,
    categories: [],
    defaultAuthenticator: '',
    groups: [
      { id: 'vine', label: 'Amazon / Vine', fields: ['asin', 'order_id', 'etv', 'tax_cost'] },
      { id: 'retail', label: 'Retail', fields: ['brand', 'model', 'upc', 'dimensions', 'color'] },
      PREP, SHIPPING
    ]
  },
  general_resale_merchandise: {
    id: 'general_resale_merchandise',
    label: 'General Resale',
    isMemorabilia: false,
    categories: [
      'Electronics', 'Tools', 'Home & Kitchen', 'Toys & Games', 'Clothing', 'Hat / Cap',
      'Books', 'Automotive', 'Office', 'Health', 'Beauty', 'Pet Supplies', 'Sports', 'Other'
    ],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Retail', fields: ['brand', 'model', 'upc', 'color', 'dimensions', 'size'] },
      PREP, SHIPPING
    ]
  }
});

const CATEGORY_TO_TYPE = (() => {
  const map = new Map();
  for (const profile of Object.values(ITEM_TYPE_PROFILES)) {
    for (const cat of profile.categories) {
      const key = cat.toLowerCase();
      if (!map.has(key)) map.set(key, profile.id);
    }
  }
  return map;
})();

/**
 * Resolves the item_type profile id for a category, title, and Vine flag.
 */
export function resolveItemType(category = '', itemName = '', isVinescout = false) {
  if (isVinescout) return ITEM_TYPES.AMAZON_VINE_RETAIL;
  const cat = String(category || '').trim().toLowerCase();
  const name = String(itemName || '').toLowerCase();
  const signed = /\b(signed|autograph|autographed|inscribed|jsa|beckett|psa\/dna|coa)\b/.test(name);

  if (cat === 'hat / cap') {
    return signed ? ITEM_TYPES.AUTOGRAPHED_APPAREL : ITEM_TYPES.GENERAL_RESALE;
  }
  if (cat && CATEGORY_TO_TYPE.has(cat)) return CATEGORY_TO_TYPE.get(cat);

  if (/\b(guitar|pickguard|pick guard|drumhead|drum head|drum stick|drumstick)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT;
  if (/\b(cd|vinyl|lp|album flat|booklet)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA;
  if (/\b(jersey|uniform)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_APPAREL;
  if (/\b(trading card|rookie card|panini|prizm|topps|bowman)\b/.test(name)) return ITEM_TYPES.TRADING_CARD_SLAB;
  if (/\b(baseball|football|basketball|helmet|bat|puck|glove|mask)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT;
  if (/\b(photo|8x10|11x14|16x20|poster|print|lithograph)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT;
  if (signed) return ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT;
  return ITEM_TYPES.GENERAL_RESALE;
}

/** Returns the ordered field groups (with field defs) for an item type. */
export function getSchemaFieldsForType(itemType) {
  const profile = ITEM_TYPE_PROFILES[itemType] || ITEM_TYPE_PROFILES.general_resale_merchandise;
  return profile.groups.map(group => ({
    id: group.id,
    label: group.label,
    fields: group.fields
      .filter(key => FIELD_DEFS[key])
      .map(key => ({ key, ...FIELD_DEFS[key] }))
  }));
}

/**
 * Returns smart outbound shipping defaults { est_shipping_cost, weight_oz }.
 */
export function getSmartShippingDefault(itemType, category = '', framingStatus = '') {
  const cat = String(category || '').trim();
  const framed = /^framed/i.test(String(framingStatus || '').trim()) || cat === 'Framed Photo';

  if (framed) return { est_shipping_cost: 18.0, weight_oz: 64 };
  if (cat === 'Guitar') return { est_shipping_cost: 45.0, weight_oz: 144 };
  if (['Helmet', 'Bat', 'Basketball'].includes(cat)) return { est_shipping_cost: 14.5, weight_oz: 48 };

  switch (itemType) {
    case ITEM_TYPES.AUTOGRAPHED_APPAREL:
      return { est_shipping_cost: 6.95, weight_oz: 18 };
    case ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT:
      return { est_shipping_cost: 6.95, weight_oz: 14 };
    case ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT:
      return { est_shipping_cost: 6.95, weight_oz: 12 };
    case ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA:
      return { est_shipping_cost: 6.95, weight_oz: cat === 'Album Flat' || /vinyl/i.test(cat) ? 24 : 12 };
    case ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT:
      return { est_shipping_cost: 6.95, weight_oz: 10 };
    case ITEM_TYPES.TRADING_CARD_SLAB:
      return { est_shipping_cost: 6.95, weight_oz: 4 };
    case ITEM_TYPES.AMAZON_VINE_RETAIL:
      return { est_shipping_cost: 6.95, weight_oz: 16 };
    default:
      return { est_shipping_cost: 6.95, weight_oz: 16 };
  }
}

/**
 * Sanitizes a Phase 2 attribute bag. Unknown keys are ignored by this helper
 * (the caller enforces the full CLIENT_SETTABLE_ATTR_KEYS allowlist); only Phase 2
 * keys are coerced and validated here.
 *
 * @returns {{ attributes: object, errors: string[] }}
 */
export function sanitizeItemAttributes(rawAttrs) {
  const errors = [];
  const attributes = {};
  if (!rawAttrs || typeof rawAttrs !== 'object' || Array.isArray(rawAttrs)) {
    return { attributes, errors: rawAttrs == null ? [] : ['attributes must be an object'] };
  }

  for (const [key, value] of Object.entries(rawAttrs)) {
    if (!PHASE2_ATTR_KEYS.includes(key)) {
      attributes[key] = value;
      continue;
    }
    if (value === undefined || value === null || value === '') continue;
    if (NUMERIC_ATTR_KEYS.has(key)) {
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0 || num > MAX_NUMERIC_ATTR) {
        errors.push(`${key} must be a non-negative number`);
        continue;
      }
      attributes[key] = Math.round(num * 100) / 100;
    } else {
      attributes[key] = String(value).trim().slice(0, MAX_ATTR_STRING_LENGTH);
    }
  }
  return { attributes, errors };
}

/** Sums addon cost attributes (auth + framing + case). */
export function computeAddonCost(attrs = {}) {
  const sum = ['addon_auth_cost', 'addon_framing_cost', 'addon_case_cost']
    .reduce((acc, k) => acc + (Number(attrs?.[k]) || 0), 0);
  return Math.round(sum * 100) / 100;
}
