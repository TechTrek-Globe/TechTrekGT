/**
 * Canonical Item Categories, Product Groups & Domain Presets for TechTrek Outpost.
 * Pure ESM module shared by modals, grid views, and listing/comps utilities.
 */
export {
  ITEM_TYPES,
  ITEM_TYPE_IDS,
  ITEM_TYPE_PROFILES,
  PHASE2_ATTR_KEYS,
  resolveItemType,
  getSchemaFieldsForType,
  getSmartShippingDefault,
  computeAddonCost
} from '../../functions/utils/itemTypeSchema.js';

export const MEMORABILIA_CATEGORIES = Object.freeze([
  'Jersey',
  'Baseball',
  'Football',
  'Basketball',
  'Helmet',
  'Mini Helmet',
  'Bat',
  'Puck',
  'Glove',
  'Mask',
  'Guitar',
  'Pickguard',
  'CD / Vinyl',
  'Album Flat',
  'Drumhead',
  'Drum Stick',
  'Photo',
  'Framed Photo',
  'Poster',
  'Card',
  'Other Memorabilia',
  'Custom Jersey',
  'Trunks / Shorts',
  'Funko Pop',
  'Diecast',
  'Bobblehead / Figurine',
  'Comic Book',
  'Magazine / Program',
  'Sealed Wax / Box',
  'Game-Used Gear',
  'Ticket Stub / Credentials'
]);

export const GENERAL_CATEGORIES = Object.freeze([
  'Electronics',
  'Tools',
  'Home & Kitchen',
  'Toys & Games',
  'Clothing',
  'Hat / Cap',
  'Books',
  'Automotive',
  'Office',
  'Health',
  'Beauty',
  'Pet Supplies',
  'Sports',
  'Other',
  'Audio & Headphones',
  'Cameras & Drones',
  'Smart Home',
  'Gaming Consoles & Gear',
  'PC Components & Accessories',
  'Motorcycle & ATV/UTV Parts',
  'Car Electronics',
  'Marine & Boat',
  'Power Tools',
  'Hand Tools',
  'Hardware & Fasteners',
  'Small Appliances',
  'Furniture & Decor',
  'Lighting',
  'Bedding & Bath',
  'Lawn & Garden',
  'Patio & Grill',
  'Pool & Spa',
  'Outdoor Gear',
  'Shoes & Sneakers',
  'Handbags & Wallets',
  'Sunglasses',
  'LEGO & Building Sets',
  'Board Games & Puzzles',
  'RC & Hobby',
  'Collectible Figures',
  'Action Figures',
  'Model Kits',
  'Golf',
  'Fitness & Weights',
  'Cycling & Camping',
  'Pro Audio & Studio',
  'Guitars & Amps (Non-Signed)',
  'DJ & PA Gear',
  'Video Games',
  'Movies & Blu-ray',
  'Vinyl & CDs (Unsigned)',
  'Networking & Printers',
  'Point of Sale / Labels',
  'Grooming & Fragrances',
  'Baby & Nursery',
  'Pet Tech',
  'Watches',
  'Jewelry',
  'Coins & Bullion'
]);

export const ALL_ITEM_CATEGORIES = Object.freeze([
  ...MEMORABILIA_CATEGORIES,
  ...GENERAL_CATEGORIES
]);

export const ITEM_CONDITIONS = Object.freeze([
  'New / Unopened',
  'Like New',
  'Authentic Used / Game-Used',
  'Mint',
  'Near Mint',
  'Excellent',
  'Very Good',
  'Good',
  'Flawed / As-Is'
]);

export const AUTH_TYPES = Object.freeze([
  'Witnessed',
  'Basic Cert',
  'Full LOA',
  'Graded Slab',
  'Team / League Holo',
  'Uncertified'
]);

export const PREP_STATUSES = Object.freeze([
  'Ready',
  'Needs Auth',
  'At Authenticator',
  'Needs Framing',
  'At Framer',
  'Needs Case/Clean'
]);

export const FRAMING_STATUSES = Object.freeze([
  'Unframed',
  'Framed',
  'Framed + Matted',
  'UV Acrylic Case',
  'Ball Cube',
  'Slab / Top Loader'
]);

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

export const INK_COLORS = Object.freeze([
  'Blue Ballpoint',
  'Black Sharpie',
  'Blue Sharpie',
  'Silver Paint Pen',
  'Gold Paint Pen',
  'White Paint Pen',
  'Red Paint Pen',
  'Other'
]);

export const ITEM_COLOR_PRESETS = Object.freeze([
  'Black',
  'White',
  'Red',
  'Blue',
  'Navy',
  'Royal Blue',
  'Green',
  'Forest Green',
  'Gold',
  'Yellow',
  'Orange',
  'Purple',
  'Silver',
  'Gray',
  'Maroon',
  'Teal',
  'Pink',
  'Brown',
  'Natural / Wood',
  'Sunburst',
  'Chrome',
  'Camo',
  'Multi-Color'
]);

export const JERSEY_STYLES = Object.freeze([
  'Custom Stitched',
  'Replica / Swingman',
  'Authentic / On-Field',
  'Game-Used / Team-Issued'
]);

export const WEARABLE_SIZE_PRESETS = Object.freeze([
  'S', 'M', 'L', 'XL', '2XL', '3XL', '48', '50', '52', '54', '56'
]);

export const PHOTO_DIMENSIONS = Object.freeze([
  '8x10',
  '11x14',
  '16x20',
  '18x24',
  '24x36',
  'Custom'
]);

export const PHOTO_FINISHES = Object.freeze([
  'Glossy',
  'Matte',
  'Canvas',
  'Lithograph / Print'
]);

export const GUITAR_TYPES = Object.freeze([
  'Display Acoustic (38")',
  'Full-Size Acoustic',
  'Electric Guitar',
  'Pickguard Only',
  'Drumhead (14")',
  'Drum Stick Pair'
]);

export const MEDIA_FORMATS = Object.freeze([
  'CD Booklet',
  'Jewel Case + CD',
  '12x12 Album Flat',
  'Vinyl LP Jacket',
  'Vinyl LP + Disc',
  'Concert Poster'
]);

export const SIGNATURE_LOCATIONS = Object.freeze([
  'Sweet Spot',
  'Side Panel',
  'Crown',
  'Front Panel',
  'Barrel',
  'Number',
  'Pickguard',
  'Guitar Body',
  'Headstock',
  'Front Booklet',
  'Album Cover',
  'On-Card',
  'Sticker Auto'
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

/**
 * Resolves a category + optional item title into one of 7 product groups
 * driving conditional inputs in EditTabDetails.
 *
 * @param {string} category
 * @param {string} [itemName]
 * @returns {'jersey_apparel'|'sports_gear'|'music_instrument'|'music_media'|'photo_print'|'trading_card'|'general'}
 */
export function resolveCategoryGroup(category = '', itemName = '') {
  const cat = String(category || '').toLowerCase().trim();
  const text = `${cat} ${String(itemName || '').toLowerCase()}`.trim();

  if (cat) {
    if (['jersey', 'custom jersey', 'clothing', 'hat / cap'].includes(cat)) return 'jersey_apparel';
    if (['baseball', 'football', 'basketball', 'helmet', 'mini helmet', 'bat', 'puck', 'glove', 'mask', 'trunks / shorts', 'game-used gear'].includes(cat)) return 'sports_gear';
    if (['guitar', 'pickguard', 'drumhead', 'drum stick'].includes(cat)) return 'music_instrument';
    if (['cd / vinyl', 'album flat'].includes(cat)) return 'music_media';
    if (['photo', 'framed photo', 'poster', 'funko pop', 'diecast', 'bobblehead / figurine', 'ticket stub / credentials', 'comic book', 'magazine / program'].includes(cat)) return 'photo_print';
    if (['card', 'trading card', 'sports cards', 'sealed wax / box'].includes(cat)) return 'trading_card';
    if (GENERAL_CATEGORIES.some(g => g.toLowerCase() === cat)) return 'general';
  }

  // Fallback heuristics when category is blank or "Memorabilia" / "Other Memorabilia"
  if (/\b(jersey|shirt|hoodie|jacket|hat|cap)\b/.test(text)) return 'jersey_apparel';
  if (/\b(guitar|pickguard|pick guard|drumhead|drum head|drum stick|drumstick)\b/.test(text)) return 'music_instrument';
  if (/\b(cd|vinyl|lp|album flat|record sleeve|booklet)\b/.test(text)) return 'music_media';
  if (/\b(photo|8x10|11x14|16x20|poster|print|lithograph)\b/.test(text)) return 'photo_print';
  if (/\b(trading card|rookie card|panini|prizm|topps|bowman|psa 10|bgs 9|sgc 10|\bcard\b)\b/.test(text)) return 'trading_card';
  if (/\b(baseball|football|basketball|helmet|bat|puck|glove|mask|omlb|rawlings|riddell)\b/.test(text)) return 'sports_gear';

  return 'general';
}

/**
 * Returns true when the category belongs to the memorabilia domain (auto-expands Subject/Auth cards).
 */
export function isMemorabiliaCategory(category = '', itemName = '') {
  const group = resolveCategoryGroup(category, itemName);
  if (group !== 'general') return true;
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
