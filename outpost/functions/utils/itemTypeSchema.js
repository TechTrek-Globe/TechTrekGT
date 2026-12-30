/**
 * Item Type Schema Registry for TechTrek Outpost.
 * Pure ESM (no env, DOM, or Node built-ins) so Cloudflare Workers and Vite client
 * code can import it directly. Do not import other app modules here.
 */

export const ITEM_TYPES = Object.freeze({
  // Autographed Memorabilia & Collectibles
  AUTOGRAPHED_APPAREL: 'autographed_apparel',
  AUTOGRAPHED_SPORTS_EQUIPMENT: 'autographed_sports_equipment',
  AUTOGRAPHED_MUSIC_INSTRUMENT: 'autographed_music_instrument',
  AUTOGRAPHED_MUSIC_MEDIA: 'autographed_music_media',
  AUTOGRAPHED_PHOTO_PRINT: 'autographed_photo_print',
  TRADING_CARD_SLAB: 'trading_card_slab',
  SIGNED_FUNKO_COLLECTIBLE: 'signed_funko_collectible',
  SIGNED_COMIC_BOOK: 'signed_comic_book',
  GAME_USED_EPHEMERA: 'game_used_ephemera',

  // Retail, Consumer Goods & Amazon / Vine
  AMAZON_VINE_RETAIL: 'amazon_vine_retail',
  RETAIL_ELECTRONICS: 'retail_electronics',
  RETAIL_AUTOMOTIVE: 'retail_automotive',
  RETAIL_TOOLS_HARDWARE: 'retail_tools_hardware',
  RETAIL_HOME_KITCHEN: 'retail_home_kitchen',
  RETAIL_LAWN_GARDEN: 'retail_lawn_garden',
  RETAIL_CLOTHING_FOOTWEAR: 'retail_clothing_footwear',
  RETAIL_TOYS_GAMES: 'retail_toys_games',
  RETAIL_COLLECTIBLES_RETAIL: 'retail_collectibles_retail',
  RETAIL_SPORTS_FITNESS: 'retail_sports_fitness',
  RETAIL_MUSIC_PRO_AUDIO: 'retail_music_pro_audio',
  RETAIL_BOOKS_MEDIA: 'retail_books_media',
  RETAIL_OFFICE_BUSINESS: 'retail_office_business',
  RETAIL_HEALTH_BEAUTY: 'retail_health_beauty',
  RETAIL_PET_BABY: 'retail_pet_baby',
  RETAIL_WATCHES_JEWELRY: 'retail_watches_jewelry',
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

/** Canonical domain presets shared by Workers, AI Vision extraction, and React forms. */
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

export const AUTHENTICATORS = Object.freeze([
  'JSA',
  'Beckett',
  'PSA',
  'ACOA',
  'SGC',
  'CGC',
  'Fanatics',
  'Upper Deck',
  'Tristar',
  'Steiner',
  'Schwartz',
  'MeiGray',
  'MLB Auth',
  'NBA Auth',
  'NFL Auth'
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
  'CD Insert',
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
  'CD Insert',
  'Front Booklet',
  'Album Cover',
  'On-Card',
  'Sticker Auto'
]);

export const SIGNATURE_LOCATIONS_BY_CATEGORY = Object.freeze({
  baseball_bat: Object.freeze(['Barrel', 'Handle', 'Sweet Spot']),
  ball: Object.freeze(['Sweet Spot', 'Side Panel', 'Panel', 'Logo Panel', 'Rawlings Panel']),
  helmet: Object.freeze(['Side Panel', 'Top / Crown', 'Crown', 'Front', 'Back', 'Visor / Facemask']),
  mini_helmet: Object.freeze(['Side Panel', 'Top / Crown', 'Crown', 'Front', 'Back', 'Visor / Facemask']),
  hat_cap: Object.freeze(['Crown', 'Front Panel', 'Side Panel', 'Bill / Brim / Visor']),
  music_media: Object.freeze(['CD Insert', 'CD Booklet', 'Front Booklet', 'Album Cover', 'Vinyl LP Jacket', 'LP Sleeve', 'Disc / CD', 'Concert Poster']),
  guitar_instrument: Object.freeze(['Pickguard', 'Guitar Body', 'Headstock', 'Drumhead']),
  trading_card: Object.freeze(['On-Card', 'Sticker Auto']),
  jersey_apparel: Object.freeze(['Number', 'Front', 'Back', 'Sleeve']),
  photo_print: Object.freeze(['Front', 'Border', 'Mat'])
});

export function getAllowedSignatureLocations({ itemType = '', category = '', itemSubtype = '' } = {}) {
  const ctx = `${itemType} ${category} ${itemSubtype}`.toLowerCase();
  const subLow = String(itemSubtype || '').trim().toLowerCase();
  if (/\bmini\s*helmet\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.mini_helmet;
  if (/\bhelmet\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.helmet;
  if (/\bbaseball\s+bat\b|\bmini\s+bat\b|\bbat\b(?!\s*(?:man|ter))/.test(ctx) && !/\b(baseball|football|basketball|helmet|card|photo|jersey|cd|vinyl)\b/.test(subLow)) return SIGNATURE_LOCATIONS_BY_CATEGORY.baseball_bat;
  if (/\b(baseball|football|basketball|soccer\s*ball|ball)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.ball;
  if (/\b(hat|cap|beanie)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.hat_cap;
  if (/\b(guitar|pickguard|drum|instrument)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.guitar_instrument;
  if (/\b(cd|vinyl|album|lp|music|media|concert\s*poster)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.music_media;
  if (/\bcard\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.trading_card;
  if (/\b(jersey|shirt|apparel|hoodie)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.jersey_apparel;
  if (/\b(photo|print|8x10|11x14|16x20)\b/.test(ctx)) return SIGNATURE_LOCATIONS_BY_CATEGORY.photo_print;
  return SIGNATURE_LOCATIONS.filter(loc => loc !== 'Barrel');
}

export const OPTION_LISTS_BY_KEY = Object.freeze({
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
  SIGNATURE_LOCATIONS
});

/**
 * Single source of truth for client-settable auction_items.attributes keys.
 * Strictly excludes server/system-managed keys (source, outpost_liquidated,
 * ebay_order_id, sale_price, sold_at).
 */
export const CLIENT_SETTABLE_ATTR_KEYS = Object.freeze([
  'asin',
  'order_id',
  'etv',
  'tax_cost',
  'cert_verified',
  'is_vinescout',
  'cert_verified_at',
  'brand',
  'team_or_band',
  'inscription',
  'size',
  'is_wearable',
  'is_custom_jersey',
  'is_pickguard_guitar',
  'target_net',
  'condition_header',
  'condition_subheader',
  'features',
  'specs',
  'compatibility',
  'model',
  'included_in_sale',
  'ai_middle_section',
  // Product-specific memorabilia & prep attributes (color is canonical across memorabilia & retail)
  'color',
  'ink_color',
  'signed_surface',
  'signature_location',
  'dimensions',
  'frame_dimensions',
  'source_lot_ref',
  'jersey_style',
  'colorway',
  'jersey_number',
  'equipment_model',
  'case_included',
  'guitar_type',
  'instrument_finish',
  'media_format',
  'album_title',
  'media_included',
  'photo_finish',
  'card_year',
  'card_set',
  'card_number',
  'parallel_serial',
  'card_grade',
  'auto_grade',
  'category_id',
  'category_path',
  // Phase 3c: category-driven eBay Item Specifics (aspects) persisted inside attributes JSON
  'ebay_title',
  'ebay_subtitle',
  'ebay_description',
  'ebay_aspects',
  'ebay_aspects_schema_v',
  'ebay_aspects_required',
  'ebay_aspects_cleared',
  'shipping_policy',
  'return_policy',
  'channel_meta',
  // Phase 3b: eBay conditionDescriptors selections (Graded 2750 / Ungraded 4000)
  'condition_descriptors',
  'condition_descriptor_required_ids',
  // Phase 2: shipping logistics, UPC, and post-acquisition add-on cost keys
  ...PHASE2_ATTR_KEYS
]);

export const CLIENT_SETTABLE_ATTR_SET = Object.freeze(new Set(CLIENT_SETTABLE_ATTR_KEYS));

/**
 * Normalizes legacy condition labels into canonical ITEM_CONDITIONS values.
 */
export function normalizeConditionLabel(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  const lower = s.toLowerCase();
  const exact = ITEM_CONDITIONS.find(c => c.toLowerCase() === lower);
  if (exact) return exact;
  if (lower === 'new' || lower === 'brand new' || lower === 'sealed' || lower === 'new / sealed' || lower === 'new with tags') {
    return 'New / Unopened';
  }
  if (lower === 'brand new / excellent' || lower === 'open box' || lower === 'like new / open box' || lower === 'mint / like new') {
    return 'Like New';
  }
  if (lower.includes('game-used') || lower.includes('game used') || lower.includes('authentic used') || lower.includes('stage-played')) {
    return 'Authentic Used / Game-Used';
  }
  if (lower === 'used' || lower === 'pre-owned') return 'Very Good';
  if (lower === 'as-is' || lower === 'for parts' || lower === 'damaged' || lower === 'flawed') return 'Flawed / As-Is';
  return s;
}

/**
 * Returns canonical preset lists for AI Vision prompts and extraction normalizers.
 */
export function getExtractionPresetLists() {
  return {
    categories: ALL_ITEM_CATEGORIES,
    itemTypes: ITEM_TYPE_IDS,
    inkColors: INK_COLORS,
    signatureLocations: SIGNATURE_LOCATIONS,
    itemColors: ITEM_COLOR_PRESETS,
    authTypes: AUTH_TYPES,
    authenticators: AUTHENTICATORS,
    jerseyStyles: JERSEY_STYLES,
    wearableSizes: WEARABLE_SIZE_PRESETS,
    photoDimensions: PHOTO_DIMENSIONS,
    photoFinishes: PHOTO_FINISHES,
    guitarTypes: GUITAR_TYPES,
    framingStatuses: FRAMING_STATUSES,
    itemConditions: ITEM_CONDITIONS,
    mediaFormats: MEDIA_FORMATS
  };
}

const NUMERIC_ATTR_KEYS = new Set([
  'weight_oz', 'pkg_length_in', 'pkg_width_in', 'pkg_height_in',
  'addon_auth_cost', 'addon_framing_cost', 'addon_case_cost'
]);
const MAX_ATTR_STRING_LENGTH = 500;
const MAX_NUMERIC_ATTR = 100000;

/** Field definitions shared by every profile. `color` is canonical across memorabilia & retail. */
export const FIELD_DEFS = Object.freeze({
  athlete_person: { label: 'Signer / Subject', input: 'text', placeholder: 'e.g. Ken Griffey Jr., Taylor Swift', scope: 'column' },
  team_or_band: { label: 'Team / Band', input: 'text', placeholder: 'e.g. Seattle Mariners, Metallica', scope: 'attr' },
  sport_genre: { label: 'Sport / Genre', input: 'text', placeholder: 'e.g. Baseball, NFL, Rock Music, Movie', scope: 'column' },
  inscription: { label: 'Inscription', input: 'text', placeholder: 'e.g. HOF 2016, SB MVP', scope: 'attr' },
  jersey_style: { label: 'Jersey Style', input: 'select', optionsKey: 'JERSEY_STYLES', scope: 'attr' },
  size: { label: 'Size', input: 'datalist', optionsKey: 'WEARABLE_SIZE_PRESETS', placeholder: 'XL, L, 52, OSFA', scope: 'attr' },
  color: { label: 'Color', input: 'datalist', optionsKey: 'ITEM_COLOR_PRESETS', placeholder: 'Black, White, Navy, Red...', scope: 'attr' },
  colorway: { label: 'Jersey Colorway / Variant', input: 'text', placeholder: 'e.g. Home White, Black Alternate', scope: 'attr' },
  jersey_number: { label: 'Jersey Number', input: 'text', placeholder: 'e.g. 24, 99', scope: 'attr' },
  brand: { label: 'Brand', input: 'text', placeholder: 'e.g. Nike, Rawlings, Riddell, Fender', scope: 'attr' },
  model: { label: 'Model / Edition', input: 'text', placeholder: 'Model # or Edition', scope: 'attr' },
  upc: { label: 'UPC / EAN', input: 'text', placeholder: '12-13 digit barcode', scope: 'attr' },
  dimensions: { label: 'Dimensions', input: 'datalist', optionsKey: 'PHOTO_DIMENSIONS', placeholder: 'e.g. 8x10, 16x20, 12x8x4 in', scope: 'attr' },
  equipment_model: { label: 'Equipment Model', input: 'text', placeholder: 'e.g. OMLB, Riddell Speed, Pro Stock', scope: 'attr' },
  signature_location: { label: 'Signature Location', input: 'datalist', optionsKey: 'SIGNATURE_LOCATIONS', placeholder: 'Sweet Spot, Number, Crown...', scope: 'attr' },
  ink_color: { label: 'Ink / Pen Color', input: 'datalist', optionsKey: 'INK_COLORS', placeholder: 'Black Sharpie, Silver Paint Pen...', scope: 'attr' },
  case_included: { label: 'Display Case Included', input: 'checkbox', scope: 'attr' },
  guitar_type: { label: 'Instrument Type', input: 'select', optionsKey: 'GUITAR_TYPES', scope: 'attr' },
  signed_surface: { label: 'Signed Surface', input: 'datalist', optionsKey: 'SIGNATURE_LOCATIONS', placeholder: 'Pickguard, Guitar Body, Album Cover...', scope: 'attr' },
  instrument_finish: { label: 'Instrument Finish', input: 'text', placeholder: 'e.g. Sunburst, Gloss Black, Natural', scope: 'attr' },
  media_format: { label: 'Media Format', input: 'select', optionsKey: 'MEDIA_FORMATS', scope: 'attr' },
  album_title: { label: 'Album / Release Title', input: 'text', placeholder: 'e.g. Master of Puppets', scope: 'attr' },
  media_included: { label: 'Disc / Record Included', input: 'checkbox', scope: 'attr' },
  photo_finish: { label: 'Photo Finish', input: 'select', optionsKey: 'PHOTO_FINISHES', scope: 'attr' },
  card_year: { label: 'Year', input: 'text', placeholder: 'e.g. 2023', scope: 'attr' },
  card_set: { label: 'Set / Publisher', input: 'text', placeholder: 'e.g. Panini Prizm, Marvel Comics', scope: 'attr' },
  card_number: { label: 'Card / Issue #', input: 'text', placeholder: 'e.g. #101', scope: 'attr' },
  parallel_serial: { label: 'Parallel / Serial', input: 'text', placeholder: 'e.g. Silver Prizm /99', scope: 'attr' },
  card_grade: { label: 'Grade', input: 'text', placeholder: 'e.g. PSA 10, CGC 9.8', scope: 'attr' },
  auto_grade: { label: 'Auto Grade', input: 'text', placeholder: 'e.g. Auto 10', scope: 'attr' },
  authenticator: { label: 'Authenticator', input: 'datalist', optionsKey: 'AUTHENTICATORS', placeholder: 'JSA, Beckett, PSA...', scope: 'column' },
  auth_type: { label: 'Auth Type', input: 'select', optionsKey: 'AUTH_TYPES', scope: 'column' },
  cert_number: { label: 'Cert #', input: 'text', placeholder: 'e.g. WA123456', scope: 'column' },
  framing_status: { label: 'Framing / Display', input: 'select', optionsKey: 'FRAMING_STATUSES', scope: 'column' },
  frame_dimensions: { label: 'Frame Dimensions', input: 'text', placeholder: 'e.g. 22x26 in', scope: 'attr' },
  asin: { label: 'ASIN', input: 'text', placeholder: 'B0XXXXXXXX', scope: 'attr' },
  order_id: { label: 'Order ID', input: 'text', placeholder: '111-1234567-1234567', scope: 'attr' },
  etv: { label: 'ETV ($)', input: 'number', scope: 'attr' },
  tax_cost: { label: 'Tax Cost ($)', input: 'number', scope: 'attr' },
  item_condition: { label: 'Condition', input: 'select', optionsKey: 'ITEM_CONDITIONS', scope: 'column' },
  condition_notes: { label: 'Condition Notes', input: 'textarea', colSpan: 'full', scope: 'column' },
  prep_status: { label: 'Prep Status', input: 'select', optionsKey: 'PREP_STATUSES', scope: 'column' },
  storage_location: { label: 'Storage Location', input: 'text', placeholder: 'Bin A-4', scope: 'column' },
  source_lot_ref: { label: 'Source Lot / Ref #', input: 'text', placeholder: 'Pristine Lot # or Ref', scope: 'attr' },
  specs: { label: 'Listing Specs (Key: Value)', input: 'textarea', colSpan: 'full', placeholder: 'Key: Value (one per line)', scope: 'attr' },
  features: { label: 'Listing Features (Bullets)', input: 'textarea', colSpan: 'full', placeholder: 'One bullet feature per line', scope: 'attr' },
  compatibility: { label: 'Vehicle / Fitment Compatibility', input: 'textarea', colSpan: 'full', placeholder: 'Make: Polaris / Model: RZR XP 1000 (2019-2023)', scope: 'attr' },
  condition_header: { label: 'Condition Header', input: 'text', placeholder: 'e.g. Like New - Display Ready', scope: 'attr' },
  condition_subheader: { label: 'Condition Subheader', input: 'text', placeholder: 'e.g. Stored in smoke-free collection', scope: 'attr' },
  included_in_sale: { label: 'Included in Sale', input: 'text', placeholder: 'e.g. Signed Jersey + JSA COA Card', scope: 'attr' },
  is_wearable: { label: 'Wearable Item', input: 'checkbox', scope: 'attr' },
  is_custom_jersey: { label: 'Custom Stitched Jersey', input: 'checkbox', scope: 'attr' },
  is_pickguard_guitar: { label: 'Signed Pickguard Guitar', input: 'checkbox', scope: 'attr' },
  target_net: { label: 'Target Net ($)', input: 'number', scope: 'attr' },
  category_id: { label: 'eBay Category ID', input: 'text', scope: 'attr' },
  category_path: { label: 'eBay Category Path', input: 'text', scope: 'attr' },
  shipping_policy: { label: 'Shipping Policy', input: 'text', scope: 'attr' },
  return_policy: { label: 'Return Policy', input: 'text', scope: 'attr' },
  channel_meta: { label: 'Channel Metadata', input: 'text', scope: 'attr' },
  ai_middle_section: { label: 'AI Description Body', input: 'textarea', colSpan: 'full', scope: 'attr' },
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
    group: 'memorabilia',
    label: 'Autographed Jersey / Apparel',
    isMemorabilia: true,
    categories: ['Jersey', 'Custom Jersey', 'Trunks / Shorts', 'Hat / Cap'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'apparel', label: 'Apparel', fields: ['jersey_style', 'size', 'color', 'colorway', 'jersey_number', 'brand', 'ink_color', 'signature_location'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_sports_equipment: {
    id: 'autographed_sports_equipment',
    group: 'memorabilia',
    label: 'Autographed Helmet / Ball / Sports Gear',
    isMemorabilia: true,
    categories: ['Baseball', 'Football', 'Basketball', 'Helmet', 'Mini Helmet', 'Bat', 'Puck', 'Glove', 'Mask'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'gear', label: 'Gear', fields: ['equipment_model', 'brand', 'color', 'signature_location', 'ink_color', 'case_included'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_music_instrument: {
    id: 'autographed_music_instrument',
    group: 'memorabilia',
    label: 'Autographed Guitar / Drum / Instrument',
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
    group: 'memorabilia',
    label: 'Autographed Vinyl / CD / Album Flat',
    isMemorabilia: true,
    categories: ['CD / Vinyl', 'Album Flat'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'media', label: 'Media', fields: ['media_format', 'album_title', 'signed_surface', 'ink_color', 'media_included'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  autographed_photo_print: {
    id: 'autographed_photo_print',
    group: 'memorabilia',
    label: 'Autographed Photo / Framed / Poster',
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
    group: 'memorabilia',
    label: 'Trading Card / Graded Slab',
    isMemorabilia: true,
    categories: ['Card', 'Sealed Wax / Box'],
    defaultAuthenticator: '',
    groups: [
      { id: 'subject', label: 'Subject', fields: ['athlete_person', 'team_or_band', 'sport_genre'] },
      { id: 'card', label: 'Card', fields: ['card_year', 'card_set', 'card_number', 'parallel_serial', 'card_grade', 'auto_grade'] },
      { id: 'coa', label: 'Grading / Authentication', fields: ['authenticator', 'cert_number'] },
      PREP, SHIPPING, ADDONS
    ]
  },
  signed_funko_collectible: {
    id: 'signed_funko_collectible',
    group: 'memorabilia',
    label: 'Signed Funko Pop / Diecast / Figurine',
    isMemorabilia: true,
    categories: ['Funko Pop', 'Diecast', 'Bobblehead / Figurine'],
    defaultAuthenticator: 'JSA',
    groups: [
      SUBJECT,
      { id: 'collectible', label: 'Collectible', fields: ['brand', 'model', 'color', 'signature_location', 'ink_color', 'case_included'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  signed_comic_book: {
    id: 'signed_comic_book',
    group: 'memorabilia',
    label: 'Signed / Graded Comic / Magazine',
    isMemorabilia: true,
    categories: ['Comic Book', 'Magazine / Program'],
    defaultAuthenticator: 'CGC',
    groups: [
      SUBJECT,
      { id: 'comic', label: 'Publication / Grade', fields: ['card_year', 'card_set', 'card_number', 'card_grade', 'signature_location', 'ink_color'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  game_used_ephemera: {
    id: 'game_used_ephemera',
    group: 'memorabilia',
    label: 'Game-Used / Ticket / Ephemera',
    isMemorabilia: true,
    categories: ['Game-Used Gear', 'Ticket Stub / Credentials'],
    defaultAuthenticator: 'MeiGray',
    groups: [
      SUBJECT,
      { id: 'provenance', label: 'Provenance', fields: ['equipment_model', 'brand', 'dimensions', 'case_included'] },
      COA, DISPLAY, PREP, SHIPPING, ADDONS
    ]
  },
  amazon_vine_retail: {
    id: 'amazon_vine_retail',
    group: 'retail',
    label: 'Amazon / Vine Retail (ASIN)',
    isMemorabilia: false,
    categories: [],
    defaultAuthenticator: '',
    groups: [
      { id: 'vine', label: 'Amazon / Vine', fields: ['asin', 'order_id', 'etv', 'tax_cost'] },
      { id: 'retail', label: 'Retail', fields: ['brand', 'model', 'upc', 'dimensions', 'color'] },
      PREP, SHIPPING
    ]
  },
  retail_electronics: {
    id: 'retail_electronics',
    group: 'retail',
    label: 'Electronics, Audio & Tech',
    isMemorabilia: false,
    categories: ['Electronics', 'Audio & Headphones', 'Cameras & Drones', 'Smart Home', 'Gaming Consoles & Gear', 'PC Components & Accessories'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Tech Specs', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_automotive: {
    id: 'retail_automotive',
    group: 'retail',
    label: 'Automotive, UTV & Powersports',
    isMemorabilia: false,
    categories: ['Automotive', 'Motorcycle & ATV/UTV Parts', 'Car Electronics', 'Marine & Boat'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Auto / Part Specs', fields: ['brand', 'model', 'upc', 'color', 'dimensions', 'compatibility'] },
      PREP, SHIPPING
    ]
  },
  retail_tools_hardware: {
    id: 'retail_tools_hardware',
    group: 'retail',
    label: 'Tools, Workshop & Hardware',
    isMemorabilia: false,
    categories: ['Tools', 'Power Tools', 'Hand Tools', 'Hardware & Fasteners'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Tool Specs', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_home_kitchen: {
    id: 'retail_home_kitchen',
    group: 'retail',
    label: 'Home, Kitchen & Appliances',
    isMemorabilia: false,
    categories: ['Home & Kitchen', 'Small Appliances', 'Furniture & Decor', 'Lighting', 'Bedding & Bath'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Home & Kitchen', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_lawn_garden: {
    id: 'retail_lawn_garden',
    group: 'retail',
    label: 'Lawn, Patio & Outdoor Living',
    isMemorabilia: false,
    categories: ['Lawn & Garden', 'Patio & Grill', 'Pool & Spa', 'Outdoor Gear'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Outdoor Specs', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_clothing_footwear: {
    id: 'retail_clothing_footwear',
    group: 'retail',
    label: 'Clothing, Shoes & Accessories (Retail)',
    isMemorabilia: false,
    categories: ['Clothing', 'Shoes & Sneakers', 'Handbags & Wallets', 'Hat / Cap', 'Sunglasses'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Apparel & Sizing', fields: ['brand', 'model', 'size', 'color', 'upc'] },
      PREP, SHIPPING
    ]
  },
  retail_toys_games: {
    id: 'retail_toys_games',
    group: 'retail',
    label: 'Toys, Board Games & LEGO',
    isMemorabilia: false,
    categories: ['Toys & Games', 'LEGO & Building Sets', 'Board Games & Puzzles', 'RC & Hobby'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Toys & Games', fields: ['brand', 'model', 'upc', 'dimensions', 'color'] },
      PREP, SHIPPING
    ]
  },
  retail_collectibles_retail: {
    id: 'retail_collectibles_retail',
    group: 'retail',
    label: 'Collectibles, Funko & Figurines (Retail)',
    isMemorabilia: false,
    categories: ['Collectible Figures', 'Action Figures', 'Model Kits'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Collectible Specs', fields: ['brand', 'model', 'upc', 'dimensions', 'color'] },
      PREP, SHIPPING
    ]
  },
  retail_sports_fitness: {
    id: 'retail_sports_fitness',
    group: 'retail',
    label: 'Sporting Goods, Golf & Fitness',
    isMemorabilia: false,
    categories: ['Sports', 'Golf', 'Fitness & Weights', 'Cycling & Camping'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Sports & Fitness', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_music_pro_audio: {
    id: 'retail_music_pro_audio',
    group: 'retail',
    label: 'Musical Instruments & Pro Audio (Retail)',
    isMemorabilia: false,
    categories: ['Pro Audio & Studio', 'Guitars & Amps (Non-Signed)', 'DJ & PA Gear'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Instrument / Audio', fields: ['brand', 'model', 'upc', 'instrument_finish', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_books_media: {
    id: 'retail_books_media',
    group: 'retail',
    label: 'Books, Video Games & Physical Media',
    isMemorabilia: false,
    categories: ['Books', 'Video Games', 'Movies & Blu-ray', 'Vinyl & CDs (Unsigned)'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Media Specs', fields: ['brand', 'model', 'upc', 'media_format', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_office_business: {
    id: 'retail_office_business',
    group: 'retail',
    label: 'Office, Printers & Commercial Supplies',
    isMemorabilia: false,
    categories: ['Office', 'Networking & Printers', 'Point of Sale / Labels'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Office / Commercial', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_health_beauty: {
    id: 'retail_health_beauty',
    group: 'retail',
    label: 'Health, Personal Care & Beauty',
    isMemorabilia: false,
    categories: ['Health', 'Beauty', 'Grooming & Fragrances'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Health & Beauty', fields: ['brand', 'model', 'upc', 'dimensions', 'color'] },
      PREP, SHIPPING
    ]
  },
  retail_pet_baby: {
    id: 'retail_pet_baby',
    group: 'retail',
    label: 'Pet Supplies, Baby & Nursery',
    isMemorabilia: false,
    categories: ['Pet Supplies', 'Baby & Nursery', 'Pet Tech'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Pet & Baby', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  retail_watches_jewelry: {
    id: 'retail_watches_jewelry',
    group: 'retail',
    label: 'Watches, Jewelry & Coins',
    isMemorabilia: false,
    categories: ['Watches', 'Jewelry', 'Coins & Bullion'],
    defaultAuthenticator: '',
    groups: [
      { id: 'retail', label: 'Watches & Jewelry', fields: ['brand', 'model', 'upc', 'color', 'dimensions'] },
      PREP, SHIPPING
    ]
  },
  general_resale_merchandise: {
    id: 'general_resale_merchandise',
    group: 'retail',
    label: 'General Resale / Miscellaneous',
    isMemorabilia: false,
    categories: ['Other'],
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
    return signed ? ITEM_TYPES.AUTOGRAPHED_APPAREL : ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR;
  }
  if (cat && CATEGORY_TO_TYPE.has(cat)) return CATEGORY_TO_TYPE.get(cat);

  if (/\b(funko|pop!|diecast|bobblehead|figurine)\b/.test(name)) {
    return signed ? ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE : ITEM_TYPES.RETAIL_COLLECTIBLES_RETAIL;
  }
  if (/\b(comic book|cgc|cbcs|magazine|si magazine)\b/.test(name) && signed) {
    return ITEM_TYPES.SIGNED_COMIC_BOOK;
  }
  if (/\b(game[- ]used|event[- ]worn|ticket stub|credentials)\b/.test(name)) {
    return ITEM_TYPES.GAME_USED_EPHEMERA;
  }
  if (/\b(guitar|pickguard|pick guard|drumhead|drum head|drum stick|drumstick)\b/.test(name)) {
    return signed || !/\b(amp|amplifier|pedal|microphone|mixer)\b/.test(name)
      ? ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT
      : ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO;
  }
  if (/\b(cd|vinyl|lp|album flat|booklet)\b/.test(name)) {
    return signed ? ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA : ITEM_TYPES.RETAIL_BOOKS_MEDIA;
  }
  if (/\b(jersey|uniform)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_APPAREL;
  if (/\b(trading card|rookie card|panini|prizm|topps|bowman)\b/.test(name)) return ITEM_TYPES.TRADING_CARD_SLAB;
  if (/\b(baseball|football|basketball|helmet|bat|puck|glove|mask)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT;
  if (/\b(photo|8x10|11x14|16x20|poster|print|lithograph)\b/.test(name)) return ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT;
  if (signed) return ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT;

  if (/\b(utv|atv|windshield|motorcycle|car part|headlight|taillight|floor mat|brake|alternator|polaris|kawasaki|honda civic|ford f-?150)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_AUTOMOTIVE;
  }
  if (/\b(drill|saw|wrench|impact driver|dewalt|milwaukee|makita|socket set|toolbox|workbench)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_TOOLS_HARDWARE;
  }
  if (/\b(headphones|earbuds|bluetooth|speaker|camera|webcam|router|monitor|laptop|tablet|keyboard|mouse|charger|power bank|hdmi|ssd)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_ELECTRONICS;
  }
  if (/\b(air fryer|coffee maker|blender|vacuum|mattress|curtain|lamp|faucet|sink|kitchen|cookware|toaster)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_HOME_KITCHEN;
  }
  if (/\b(mower|trimmer|hose|sprinkler|patio|grill|pool|garden|planter|outdoor light)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_LAWN_GARDEN;
  }
  if (/\b(shoes|sneakers|boots|jacket|hoodie|shirt|jeans|pants|coat|dress|sunglasses|handbag|backpack)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR;
  }
  if (/\b(lego|board game|puzzle|doll|nerf|rc car|toy)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_TOYS_GAMES;
  }
  if (/\b(dog|cat|pet|litter|aquarium|collar|leash|stroller|baby monitor|crib)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_PET_BABY;
  }
  if (/\b(watch|rolex|seiko|ring|necklace|bracelet|earring|coin|bullion|silver eagle)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_WATCHES_JEWELRY;
  }
  if (/\b(printer|toner|ink cartridge|label maker|shredder|desk chair|standing desk)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_OFFICE_BUSINESS;
  }
  if (/\b(shampoo|serum|perfume|cologne|razor|toothbrush|massage gun|vitamin|supplement)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_HEALTH_BEAUTY;
  }
  if (/\b(golf|dumbbell|treadmill|yoga|bicycle|bike helmet|tent|sleeping bag|fishing)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_SPORTS_FITNESS;
  }
  if (/\b(book|novel|textbook|blu-ray|dvd|ps5|xbox|nintendo switch)\b/.test(name)) {
    return ITEM_TYPES.RETAIL_BOOKS_MEDIA;
  }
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
    case ITEM_TYPES.SIGNED_COMIC_BOOK:
      return { est_shipping_cost: 6.95, weight_oz: 10 };
    case ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE:
    case ITEM_TYPES.RETAIL_COLLECTIBLES_RETAIL:
      return { est_shipping_cost: 6.95, weight_oz: 14 };
    case ITEM_TYPES.GAME_USED_EPHEMERA:
      return { est_shipping_cost: 9.95, weight_oz: 24 };
    case ITEM_TYPES.TRADING_CARD_SLAB:
    case ITEM_TYPES.RETAIL_WATCHES_JEWELRY:
      return { est_shipping_cost: 6.95, weight_oz: 4 };
    case ITEM_TYPES.RETAIL_AUTOMOTIVE:
    case ITEM_TYPES.RETAIL_TOOLS_HARDWARE:
    case ITEM_TYPES.RETAIL_HOME_KITCHEN:
    case ITEM_TYPES.RETAIL_LAWN_GARDEN:
      return { est_shipping_cost: 9.95, weight_oz: 36 };
    case ITEM_TYPES.RETAIL_SPORTS_FITNESS:
    case ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO:
      return { est_shipping_cost: 9.95, weight_oz: 32 };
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

/**
 * Derives a tailored Target Listing Window & Seasonality string from item_type,
 * category, sport/genre, and title cues.
 */
export function getSmartListingWindow(itemType = '', category = '', sportGenre = '', itemName = '') {
  const text = `${category} ${sportGenre} ${itemName}`.toLowerCase();

  if (/\b(football|nfl|super\s*bowl|bears|chiefs|cowboys|packers|eagles|49ers|steelers|bills|ravens|lions|vikings|patriots|mini\s*helmet|helmet)\b/.test(text) && !/\b(baseball|batting|hockey|motorcycle|bike)\b/.test(text)) {
    return 'NFL Draft (Apr), Kickoff (Aug-Sep) & Playoffs / Super Bowl (Dec-Feb)';
  }
  if (/\b(baseball|mlb|world\s*series|yankees|dodgers|cubs|red\s*sox|braves|omlb|bat)\b/.test(text)) {
    return 'Spring Training & Opening Day (Feb-Apr), All-Star Break (Jul) & Postseason (Oct-Nov)';
  }
  if (/\b(basketball|nba|wnba|ncaa|march\s*madness|lakers|celtics|bulls|warriors|spalding)\b/.test(text)) {
    return 'NBA Tip-Off (Oct), March Madness (Mar) & Playoffs / Finals (Apr-Jun)';
  }
  if (/\b(hockey|nhl|stanley\s*cup|puck|blackhawks|bruins|penguins|rangers|oilers|red\s*wings)\b/.test(text)) {
    return 'NHL Opening Week (Oct), Trade Deadline & Stanley Cup Playoffs (Mar-Jun)';
  }
  if (/\b(ufc|mma|boxing|combat|wwe|wrestling|trunks|fight|glove|belt)\b/.test(text)) {
    return 'Major PPV, Fight Week & WrestleMania Windows (Year-Round)';
  }
  if (/\b(golf|masters|pga|ryder)\b/.test(text)) {
    return 'Masters Week (Apr) & PGA Major Championship Season (Apr-Aug)';
  }
  if (itemType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT || itemType === ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA || itemType === ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO || /\b(music|band|rock|metal|country|pop|rap|guitar|pickguard|vinyl|cd|album|drum|concert|tour)\b/.test(text)) {
    return 'Active Tour Dates, Album Anniversaries & Q4 Holiday Gifting (Oct-Dec)';
  }
  if (itemType === ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE || itemType === ITEM_TYPES.SIGNED_COMIC_BOOK || /\b(movie|film|horror|tv|disney|marvel|star\s*wars|comic|funko|diecast|figurine|bobblehead)\b/.test(text)) {
    return 'Convention Season (Jul-Oct) & Q4 Collector Gifting (Oct-Dec)';
  }
  if (itemType === ITEM_TYPES.TRADING_CARD_SLAB || /\b(card|rookie|prizm|topps|bowman|panini|wax)\b/.test(text)) {
    return 'Season Kickoff, Rookie Debuts & Award / Playoff Peaks (Year-Round)';
  }
  if (itemType === ITEM_TYPES.RETAIL_LAWN_GARDEN || itemType === ITEM_TYPES.RETAIL_SPORTS_FITNESS) {
    return 'Spring & Summer Peak (Mar-Aug)';
  }
  if (itemType === ITEM_TYPES.RETAIL_AUTOMOTIVE) {
    return 'Spring Riding & Summer Build Season (Mar-Sep)';
  }
  if (itemType === ITEM_TYPES.RETAIL_TOOLS_HARDWARE) {
    return 'Spring DIY Season, Father\'s Day (Jun) & Q4 Gifting (Oct-Dec)';
  }
  if (itemType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR) {
    return 'Seasonal Transitions, Back-to-School (Aug) & Q4 Holiday Peak';
  }
  if (ITEM_TYPE_PROFILES[itemType]?.isMemorabilia) {
    return 'Season Openers, Playoffs, Inductions & Q4 Holiday Gifting';
  }
  return 'Year-Round & Q4 Holiday Peak (Oct-Dec)';
}
