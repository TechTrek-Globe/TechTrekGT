/**
 * Canonical Item Categories, Product Groups & Domain Presets for TechTrek Outpost.
 * Pure ESM module shared by modals, grid views, and listing/comps utilities.
 */
import {
  ITEM_TYPES,
  ITEM_TYPE_IDS,
  ITEM_TYPE_PROFILES,
  FIELD_DEFS,
  PHASE2_ATTR_KEYS,
  CLIENT_SETTABLE_ATTR_KEYS,
  CLIENT_SETTABLE_ATTR_SET,
  MEMORABILIA_CATEGORIES,
  GENERAL_CATEGORIES,
  ALL_ITEM_CATEGORIES,
  ITEM_CONDITIONS,
  AUTH_TYPES,
  AUTHENTICATORS,
  PREP_STATUSES,
  FRAMING_STATUSES,
  INK_COLORS,
  ITEM_COLOR_PRESETS,
  JERSEY_STYLES,
  WEARABLE_SIZE_PRESETS,
  PHOTO_DIMENSIONS,
  PHOTO_FINISHES,
  GUITAR_TYPES,
  MEDIA_FORMATS,
  SIGNATURE_LOCATIONS,
  OPTION_LISTS_BY_KEY,
  normalizeConditionLabel,
  getExtractionPresetLists,
  resolveItemType,
  getSchemaFieldsForType,
  getSmartShippingDefault,
  getSmartListingWindow,
  computeAddonCost
} from '../../functions/utils/itemTypeSchema.js';

export {
  ITEM_TYPES,
  ITEM_TYPE_IDS,
  ITEM_TYPE_PROFILES,
  FIELD_DEFS,
  PHASE2_ATTR_KEYS,
  CLIENT_SETTABLE_ATTR_KEYS,
  CLIENT_SETTABLE_ATTR_SET,
  MEMORABILIA_CATEGORIES,
  GENERAL_CATEGORIES,
  ALL_ITEM_CATEGORIES,
  ITEM_CONDITIONS,
  AUTH_TYPES,
  AUTHENTICATORS,
  PREP_STATUSES,
  FRAMING_STATUSES,
  INK_COLORS,
  ITEM_COLOR_PRESETS,
  JERSEY_STYLES,
  WEARABLE_SIZE_PRESETS,
  PHOTO_DIMENSIONS,
  PHOTO_FINISHES,
  GUITAR_TYPES,
  MEDIA_FORMATS,
  SIGNATURE_LOCATIONS,
  OPTION_LISTS_BY_KEY,
  normalizeConditionLabel,
  getExtractionPresetLists,
  resolveItemType,
  getSchemaFieldsForType,
  getSmartShippingDefault,
  getSmartListingWindow,
  computeAddonCost
};

export const SOURCE_VENDORS = Object.freeze([
  'Pristine Auction',
  'Heritage',
  'Goldin',
  'eBay',
  'Private Signing',
  'Local Estate',
  'Amazon Vine',
  'Retail',
  'Other'
]);

export const SUBTYPE_PRESETS_BY_GROUP = Object.freeze({
  jersey_apparel: ['Custom Stitched', 'Nike Game', 'Mitchell & Ness', 'Authentic On-Field', 'Replica', 'Signed Cap / Hat'],
  sports_gear: ['OMLB Official MLB', 'Black Pearl Baseball', 'World Series Ball', 'NFL Duke Football', 'Riddell Speed Full-Size', 'Riddell Speed Mini', 'Lunar Eclipse Mini', 'Pro Model Bat', 'Official Game Puck', 'Boxing Glove'],
  music_instrument: ['Display Acoustic (38")', 'Full-Size Acoustic', 'Electric Guitar', 'Signed Pickguard Only', '14" Drumhead', 'Drum Stick Pair'],
  music_media: ['CD Booklet Insert', 'Jewel Case + CD', '12x12 Album Flat', 'Vinyl LP Jacket', 'Vinyl LP + Record'],
  photo_print: ['8x10 Photo', '11x14 Photo', '16x20 Photo', 'Framed 8x10', 'Framed 16x20', 'Concert / Event Poster'],
  trading_card: ['Graded Slab', 'Raw Single', 'Autograph Patch (RPA)', 'Rookie Card', 'Sealed Wax / Box'],
  general: ['New Retail', 'Open Box', 'Used / Pre-Owned', 'Collectible Figure', 'Accessory / Part']
});

export const CATEGORY_GROUP_LABELS = Object.freeze({
  jersey_apparel: 'Jersey & Apparel Specifics',
  sports_gear: 'Ball, Helmet & Equipment Specifics',
  music_instrument: 'Guitar, Pickguard & Music Gear Specifics',
  music_media: 'CD, Vinyl & Album Flat Specifics',
  photo_print: 'Photo & Print Specifics',
  trading_card: 'Trading Card Specifics',
  general: 'Product & Retail Specifics'
});

export const SUBTYPE_PRESETS_BY_TYPE = Object.freeze({
  autographed_apparel: SUBTYPE_PRESETS_BY_GROUP.jersey_apparel,
  autographed_sports_equipment: SUBTYPE_PRESETS_BY_GROUP.sports_gear,
  autographed_music_instrument: SUBTYPE_PRESETS_BY_GROUP.music_instrument,
  autographed_music_media: SUBTYPE_PRESETS_BY_GROUP.music_media,
  autographed_photo_print: SUBTYPE_PRESETS_BY_GROUP.photo_print,
  trading_card_slab: SUBTYPE_PRESETS_BY_GROUP.trading_card,
  signed_funko_collectible: ['Signed Funko Pop', 'Chase / Exclusive Pop', 'Signed 1:24 Diecast', 'Signed Bobblehead / Figurine'],
  signed_comic_book: ['CGC Signature Series Slab', 'CBCS Verified Signature', 'Raw Signed Comic', 'Signed Magazine / Program'],
  game_used_ephemera: ['Game-Used Jersey / Gear', 'Event-Worn Memorabilia', 'Signed Ticket Stub', 'Press / VIP Credentials']
});

/**
 * Returns subtype presets for a given item_type (falling back to general presets).
 */
export function getSubtypePresetsForType(itemType = '') {
  return SUBTYPE_PRESETS_BY_TYPE[itemType] || SUBTYPE_PRESETS_BY_GROUP.general;
}

/**
 * Backwards-compatible wrapper mapping item_type / category to legacy 7-group keys.
 * Fixes prior Clothing -> jersey_apparel and Trunks / Shorts -> sports_gear drift.
 *
 * @param {string} category
 * @param {string} [itemName]
 * @returns {'jersey_apparel'|'sports_gear'|'music_instrument'|'music_media'|'photo_print'|'trading_card'|'general'}
 */
export function resolveCategoryGroup(category = '', itemName = '') {
  const itemType = resolveItemType(category, itemName, false);
  switch (itemType) {
    case ITEM_TYPES.AUTOGRAPHED_APPAREL:
      return 'jersey_apparel';
    case ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT:
    case ITEM_TYPES.GAME_USED_EPHEMERA:
      return 'sports_gear';
    case ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT:
      return 'music_instrument';
    case ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA:
      return 'music_media';
    case ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT:
    case ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE:
    case ITEM_TYPES.SIGNED_COMIC_BOOK:
      return 'photo_print';
    case ITEM_TYPES.TRADING_CARD_SLAB:
      return 'trading_card';
    default:
      return 'general';
  }
}

/**
 * Returns true when the category belongs to the memorabilia domain (auto-expands Subject/Auth cards).
 */
export function isMemorabiliaCategory(category = '', itemName = '') {
  const itemType = resolveItemType(category, itemName, false);
  if (ITEM_TYPE_PROFILES[itemType]?.isMemorabilia) return true;
  const cat = String(category || '').toLowerCase().trim();
  if (cat === 'other memorabilia' || cat === 'memorabilia') return true;
  return /\b(signed|autograph|autographed|jsa|beckett|psa\/dna|coa)\b/i.test(String(itemName || ''));
}

/**
 * Returns true if framing_status indicates a framed display requiring frame dimensions.
 */
export function isFramedStatus(framingStatus = '') {
  const s = String(framingStatus || '').toLowerCase();
  return s === 'framed' || s === 'framed + matted' || s.startsWith('framed');
}

const AUTHENTIC_USED_NEGATIONS_RE = /\b(?:never\s+(?:installed\s+or\s+)?used|new\s*\/\s*unused|un-?used|not\s+(?:game[- ]|stage[- ]|event[- ]|player[- ]|tour[- ])?(?:used|worn|played)|non[- ](?:game[- ]|stage[- ]|tour[- ])?(?:used|worn|played))\b/gi;
const AUTHENTIC_USED_SIGNALS_RE = /\b(?:authentic\s+used|game[- ]used|game[- ]worn|event[- ]worn|match[- ]worn|fight[- ]worn|ring[- ]worn|race[- ]used|player[- ]worn|team[- ]issued|stage[- ]used|stage[- ]played|tour[- ]used|concert[- ]used|actual[- ]played|played\s+guitar|used\s+guitar|used\s+drum\s*stick|used\s+drumstick|used\s+baseball|used\s+bat|used\s+helmet|used\s+jersey|used\s+glove|used\s+puck)\b/i;

/**
 * Returns true when an item explicitly indicates authentic game-used, stage-played,
 * or worn memorabilia (ignoring negated phrases like "never used" or "non-stage-played").
 *
 * @param {object|string} itemOrText
 * @returns {boolean}
 */
export function isAuthenticUsedMemorabilia(itemOrText = {}) {
  const rawText = typeof itemOrText === 'string'
    ? itemOrText
    : [
        itemOrText?.item_condition,
        itemOrText?.condition,
        itemOrText?.item_subtype,
        itemOrText?.item_name,
        itemOrText?.title,
        itemOrText?.condition_notes,
        itemOrText?.notes
      ].filter(Boolean).join(' ');

  if (!rawText) return false;
  const cleaned = String(rawText).replace(AUTHENTIC_USED_NEGATIONS_RE, ' ');
  return AUTHENTIC_USED_SIGNALS_RE.test(cleaned);
}

/**
 * Returns true when an item or invoice originated from Pristine Auction
 * (excluding Amazon / VineScout intakes).
 *
 * @param {object} item
 * @param {object} [invoice]
 * @returns {boolean}
 */
export function isPristineAuctionItem(item = {}, invoice = {}) {
  if (item?.is_vinescout) return false;
  const invRef = String(item?.invoice_ref || invoice?.invoice_ref || '').trim();
  if (/^(?:AMAZON|VSCOUT)-/i.test(invRef)) return false;

  const vendor = String(item?.source_vendor || invoice?.source_vendor || '').trim();
  if (/pristine/i.test(vendor)) return true;

  const desc = String(invoice?.description || item?.invoice_description || item?.description || '').trim();
  if (/pristine/i.test(invRef) || /pristine/i.test(desc)) return true;

  return /^(?:Batch\s+)?\d{6,8}$/i.test(invRef);
}

export const PRISTINE_DEFAULT_CONDITION_NOTE = 'Like new from smoke free collection. Please review the listing photos carefully for specifics.';

/**
 * Resolves default condition notes/description for Pristine Auction items
 * without overwriting explicit user notes or Authentic Used / Game-Used items.
 */
export function resolveDefaultConditionNotes(item = {}, invoice = {}) {
  const explicit = String(item?.condition_notes || '').trim();
  if (explicit) return explicit;
  if (isAuthenticUsedMemorabilia(item)) return '';
  if (isPristineAuctionItem(item, invoice)) return PRISTINE_DEFAULT_CONDITION_NOTE;
  return '';
}

/**
 * Resolves effective condition without overwriting explicit user values.
 * Pristine Auction signed items default to "Like New" unless game/stage-used signals exist.
 *
 * @param {object} item
 * @param {object} [invoice]
 * @returns {string}
 */
export function resolveDefaultItemCondition(item = {}, invoice = {}) {
  let parsedAttrs = {};
  if (typeof item?.attributes === 'string') {
    try {
      const parsed = JSON.parse(item.attributes);
      if (parsed && typeof parsed === 'object') parsedAttrs = parsed;
    } catch (_) {}
  } else if (item?.attributes && typeof item.attributes === 'object') {
    parsedAttrs = item.attributes;
  }

  const explicit = String(item?.item_condition || item?.condition || parsedAttrs?.condition || '').trim();
  if (explicit) return explicit;

  if (isAuthenticUsedMemorabilia(item)) return 'Authentic Used / Game-Used';
  if (isPristineAuctionItem(item, invoice)) return 'Like New';
  return '';
}
