/**
 * Dynamic form visibility and placeholder configuration driven by Outpost's
 * canonical itemTypeSchema profiles (itemType + category + title context).
 */
import { ITEM_TYPES, ITEM_TYPE_PROFILES, resolveItemType } from './itemCategories.js';

const AUTOMOTIVE_RE = /\b(automotive|vehicle|utv|atv|car|truck|motorcycle|tractor|boat|marine|windshield|powersports|side[- ]by[- ]side)\b/i;
const CLOTHING_RE = /\b(clothing|apparel|shirt|t-shirt|tee|jersey|hoodie|jacket|hat|cap|sweatshirt|vest|shoes|sneakers|boots)\b/i;
const GUITAR_RE = /\b(guitar|pickguard|pick guard)\b/i;

export const ITEM_TYPE_OPTIONS = Object.freeze(
  Object.values(ITEM_TYPE_PROFILES).map(p => ({
    id: p.id,
    group: p.group || (p.isMemorabilia ? 'memorabilia' : 'retail'),
    label: p.label,
    isMemorabilia: p.isMemorabilia
  }))
);

export const ITEM_TYPE_GROUPS = Object.freeze([
  {
    id: 'memorabilia',
    label: 'Memorabilia & Collectibles',
    options: ITEM_TYPE_OPTIONS.filter(o => o.group === 'memorabilia')
  },
  {
    id: 'retail',
    label: 'Retail, Consumer & Amazon / Vine',
    options: ITEM_TYPE_OPTIONS.filter(o => o.group === 'retail')
  }
]);

const RETAIL_PLACEHOLDERS = {
  [ITEM_TYPES.RETAIL_ELECTRONICS]: {
    title: 'e.g. Sony WH-1000XM5 Wireless Noise Canceling Headphones Black',
    brand: 'e.g. Sony, Apple, Anker, Logitech',
    productType: 'e.g. Electronics, Audio & Headphones, Smart Home',
    features: 'Active noise cancellation with multi-device Bluetooth\nIncludes original USB-C cable and protective case\nTested and verified 100% functional',
    specs: 'Brand: Sony\nModel: WH-1000XM5\nColor: Black\nConnectivity: Bluetooth 5.2 / 3.5mm',
    description: 'Clean, tested consumer electronics item from a smoke-free environment. Exact item pictured...',
    included: 'Device with accessories and packaging as shown in listing photos.'
  },
  [ITEM_TYPES.RETAIL_AUTOMOTIVE]: {
    title: 'e.g. KEMIMOTO UTV Flip Windshield for Kawasaki Mule 4000 4010',
    brand: 'e.g. KEMIMOTO, Rough Country, Polaris',
    productType: 'e.g. Flip-Up Front UTV Windshield, Auto Part',
    features: 'Flip-up design provides open, vented, and closed positions\nHard-coated scratch-resistant polycarbonate construction\nDirect clamp-on installation with hardware included',
    specs: 'Material: Hard-Coated Polycarbonate\nColor: Clear\nPlacement: Front',
    description: 'Offered is a new automotive / powersports component designed for reliable fitment...',
    included: 'Part / assembly with mounting hardware as pictured.'
  },
  [ITEM_TYPES.RETAIL_TOOLS_HARDWARE]: {
    title: 'e.g. DeWalt 20V MAX XR Brushless 1/2" Impact Wrench (Tool Only)',
    brand: 'e.g. DeWalt, Milwaukee, Makita, Bosch',
    productType: 'e.g. Power Tools, Hand Tools, Workshop Hardware',
    features: 'Brushless motor delivers high torque and extended runtime\nVariable-speed trigger with integrated LED work light\nInspected and ready for jobsite or shop use',
    specs: 'Brand: DeWalt\nPower Source: 20V Battery\nDrive / Size: 1/2 in.',
    description: 'Clean workshop tool / hardware item carefully inspected and stored indoors...',
    included: 'Tool / hardware item exactly as pictured.'
  },
  [ITEM_TYPES.RETAIL_HOME_KITCHEN]: {
    title: 'e.g. Ninja Foodi DualZone 8-Qt Air Fryer Stainless Steel',
    brand: 'e.g. Ninja, KitchenAid, Shark, Dyson',
    productType: 'e.g. Home & Kitchen, Small Appliances, Lighting',
    features: 'Dual independent cooking baskets with Smart Finish\nEasy-to-clean nonstick crisper plates\nStored in a clean, smoke-free home',
    specs: 'Brand: Ninja\nCapacity: 8 Quart\nFinish: Black / Stainless',
    description: 'Clean home or kitchen item ready for everyday use. Please review all listing photos...',
    included: 'Main unit and removable trays / accessories shown in photos.'
  },
  [ITEM_TYPES.RETAIL_LAWN_GARDEN]: {
    title: 'e.g. EGO Power+ 56V 15" String Trimmer / Patio Outdoor Set',
    brand: 'e.g. EGO, Weber, Rain Bird, Gorilla Carts',
    productType: 'e.g. Lawn & Garden, Patio & Grill, Pool & Spa',
    features: 'Weather-resistant outdoor construction\nQuick assembly with standard hardware\nClean unused or gently inspected condition',
    specs: 'Brand: EGO\nUse: Outdoor / Patio\nPower: Cordless / Manual',
    description: 'Outdoor lawn, garden, or patio equipment in clean condition...',
    included: 'Unit and included outdoor attachments / parts as pictured.'
  },
  [ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR]: {
    title: 'e.g. Nike Air Max 90 Men Size 10.5 White / Black Sneakers',
    brand: 'e.g. Nike, Carhartt, Patagonia, Levi\'s',
    productType: 'e.g. Clothing, Shoes & Sneakers, Hat / Cap',
    features: 'Authentic retail apparel / footwear item\nClean condition from a smoke-free environment\nShips fast with protective poly mailer or box',
    specs: 'Brand: Nike\nSize: 10.5\nColor: White / Black',
    description: 'Clean retail clothing, footwear, or accessory item. Please check measurements and photos...',
    included: 'Exact garment / footwear item pictured (box included only if shown).'
  },
  [ITEM_TYPES.RETAIL_TOYS_GAMES]: {
    title: 'e.g. LEGO Star Wars Millennium Falcon 75257 Sealed Set',
    brand: 'e.g. LEGO, Hasbro, Mattel, Nintendo',
    productType: 'e.g. Toys & Games, LEGO & Building Sets, Board Games',
    features: 'Factory-sealed or verified complete components\nClean box graphics stored away from sunlight\nPackaged carefully in sturdy outer box',
    specs: 'Brand: LEGO\nRecommended Age: 9+\nCondition: New',
    description: 'Clean toy, game, or hobby kit stored safely in a smoke-free home...',
    included: 'Complete toy / game set and original packaging as shown.'
  },
  [ITEM_TYPES.RETAIL_COLLECTIBLES_RETAIL]: {
    title: 'e.g. Funko Pop! Star Wars #540 Convention Exclusive Vinyl Figure',
    brand: 'e.g. Funko, Bandai, NECA, McFarlane',
    productType: 'e.g. Collectible Figures, Action Figures, Model Kits',
    features: 'Crisp display window box condition\nIncludes soft protector where noted\nShipped double-boxed / bubble wrapped for collectors',
    specs: 'Brand: Funko\nSeries / Number: #540\nMaterial: Vinyl',
    description: 'Collector figure stored upright out of direct sunlight in a smoke-free collection...',
    included: 'Collectible figure in original display packaging.'
  },
  [ITEM_TYPES.RETAIL_SPORTS_FITNESS]: {
    title: 'e.g. TaylorMade Stealth 2 Driver 10.5 Reg Flex + Headcover',
    brand: 'e.g. TaylorMade, Callaway, Garmin, Yeti',
    productType: 'e.g. Golf, Fitness & Weights, Cycling & Camping',
    features: 'Clean face / grip with minimal handling wear\nAuthentic retail sporting goods equipment\nPacked in rigid protective shipping box',
    specs: 'Brand: TaylorMade\nSport: Golf\nDexterity / Spec: Right Handed',
    description: 'Sporting goods / outdoor fitness gear inspected and ready for the course or trail...',
    included: 'Equipment and matching headcover / accessories shown.'
  },
  [ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO]: {
    title: 'e.g. Shure SM7B Cardioid Dynamic Studio Vocal Microphone',
    brand: 'e.g. Shure, Fender, Focusrite, Yamaha',
    productType: 'e.g. Pro Audio & Studio, Guitars & Amps (Non-Signed)',
    features: 'Clean studio / stage condition with zero functional issues\nTested prior to listing\nShipped well-padded in sturdy outer carton',
    specs: 'Brand: Shure\nModel: SM7B\nType: Dynamic Microphone',
    description: 'Clean musical instrument or pro audio gear from a smoke-free studio...',
    included: 'Instrument / audio unit and mounts/cables pictured.'
  },
  [ITEM_TYPES.RETAIL_BOOKS_MEDIA]: {
    title: 'e.g. Hardcover Art Book / PS5 / 4K UHD Blu-ray Steelbook',
    brand: 'e.g. Sony, Nintendo, Penguin, Criterion',
    productType: 'e.g. Books, Video Games, Movies & Blu-ray',
    features: 'Clean spine, pages, or scratch-free disc surface\nStored upright in climate-controlled shelf\nShipped in rigid media mailer',
    specs: 'Format: Hardcover / Disc\nRegion: Region A / NTSC',
    description: 'Clean book, video game, or physical media item ready for fast dispatch...',
    included: 'Book / case / disc and inserts as pictured.'
  },
  [ITEM_TYPES.RETAIL_OFFICE_BUSINESS]: {
    title: 'e.g. Rollo Wireless Thermal Shipping Label Printer 4x6',
    brand: 'e.g. Rollo, Brother, Zebra, TP-Link',
    productType: 'e.g. Office, Networking & Printers, POS Supplies',
    features: 'High-speed commercial grade output\nIncludes power adapter and starter labels where pictured\nClean tested unit ready for immediate setup',
    specs: 'Brand: Rollo\nInterface: USB / Wi-Fi',
    description: 'Commercial office, networking, or label hardware in clean working order...',
    included: 'Hardware unit and power/data cables shown in photos.'
  },
  [ITEM_TYPES.RETAIL_HEALTH_BEAUTY]: {
    title: 'e.g. Philips Sonicare DiamondClean Smart Electric Toothbrush Kit',
    brand: 'e.g. Philips, Dyson, La Roche-Posay, Theragun',
    productType: 'e.g. Health, Beauty, Grooming & Fragrances',
    features: 'Factory-sealed / sanitary new condition\nStored in cool, dry, smoke-free environment\nFast tracked dispatch',
    specs: 'Brand: Philips\nCondition: Brand New Sealed',
    description: 'New or unused personal care, grooming, or health device...',
    included: 'Complete kit and sealed attachments as pictured.'
  },
  [ITEM_TYPES.RETAIL_PET_BABY]: {
    title: 'e.g. Tractive GPS Dog Tracker / Hatch Rest+ Baby Sound Machine',
    brand: 'e.g. Tractive, PetSafe, Hatch, Graco',
    productType: 'e.g. Pet Supplies, Baby & Nursery, Pet Tech',
    features: 'Pet-safe / baby-safe durable materials\nClean unused or inspected open-box condition\nShips promptly with tracking',
    specs: 'Brand: PetSafe\nSize / Fit: Medium-Large',
    description: 'Clean pet or nursery product from a smoke-free environment...',
    included: 'Complete product with charging base / collar / parts pictured.'
  },
  [ITEM_TYPES.RETAIL_WATCHES_JEWELRY]: {
    title: 'e.g. Seiko 5 Sports Automatic Watch SRPD55 Stainless Steel',
    brand: 'e.g. Seiko, Citizen, Tissot, U.S. Mint',
    productType: 'e.g. Watches, Jewelry, Coins & Bullion',
    features: 'Clean crystal and crisp bezel / dial details\nVerified authenticity and accurate timekeeping\nShipped insured in padded rigid box',
    specs: 'Brand: Seiko\nMovement: Automatic\nCase Size: 42.5mm',
    description: 'Clean timepiece, fine jewelry, or numismatic collectible inspected under magnification...',
    included: 'Watch / piece and presentation box / extra links if pictured.'
  }
};

/**
 * Derives category-driven visibility flags from an eBay category path
 * (e.g. "Collectibles > Sports Memorabilia > ... > Trading Cards"). An empty path
 * returns all false so the legacy item_type + regex heuristics run unchanged.
 */
export function deriveCategoryVisibility(categoryPath = '') {
  const path = String(categoryPath || '');
  if (!path.trim()) {
    return { isTradingCardCategory: false, isMemorabiliaCategory: false, isRetailCategory: false };
  }
  return {
    isTradingCardCategory: /trading cards?|sports cards?|sports trading cards?/i.test(path),
    isMemorabiliaCategory: /memorabilia|autograph|game[- ]used|signed/i.test(path),
    isRetailCategory: /^everything else|consumer electronics|clothing, shoes|home & garden/i.test(path)
  };
}

/**
 * Resolves visible sections, fields, checkboxes, and category-appropriate placeholders
 * for the Multi-Channel Listing Creator details form.
 */
export function resolveListingFormConfig({
  itemType = '',
  category = '',
  productType = '',
  title = '',
  asinInput = '',
  compatibility = '',
  athlete = '',
  authenticator = '',
  isWearable = false,
  isCustomJersey = false,
  isPickguardSignedGuitar = false,
  isVinescout = false,
  categoryId = '',
  categoryPath = '',
  fieldValues = {}
} = {}) {
  const effectiveCategory = productType || category || '';
  const resolvedType = (itemType && ITEM_TYPE_PROFILES[itemType])
    ? itemType
    : resolveItemType(effectiveCategory, title, Boolean(isVinescout || asinInput));

  const profile = ITEM_TYPE_PROFILES[resolvedType] || ITEM_TYPE_PROFILES.general_resale_merchandise;
  const contextText = `${effectiveCategory} ${title}`.trim();
  const categoryVisibility = deriveCategoryVisibility(categoryPath);
  const hasValue = (key) => Boolean(String((fieldValues || {})[key] ?? '').trim());

  const isMemorabilia = Boolean(profile.isMemorabilia);
  const isApparelType = resolvedType === ITEM_TYPES.AUTOGRAPHED_APPAREL;
  const isEquipmentType = resolvedType === ITEM_TYPES.AUTOGRAPHED_SPORTS_EQUIPMENT;
  const isInstrumentType = resolvedType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT;
  const isMediaType = resolvedType === ITEM_TYPES.AUTOGRAPHED_MUSIC_MEDIA;
  const isPhotoType = resolvedType === ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT;
  const isCardType = resolvedType === ITEM_TYPES.TRADING_CARD_SLAB || categoryVisibility.isTradingCardCategory;
  const isFunkoSignedType = resolvedType === ITEM_TYPES.SIGNED_FUNKO_COLLECTIBLE;
  const isComicType = resolvedType === ITEM_TYPES.SIGNED_COMIC_BOOK;
  const isGameUsedType = resolvedType === ITEM_TYPES.GAME_USED_EPHEMERA;
  const isRetailType = !isMemorabilia;

  const isAutomotive = resolvedType === ITEM_TYPES.RETAIL_AUTOMOTIVE || (isRetailType && AUTOMOTIVE_RE.test(contextText));
  const isClothingRetail = resolvedType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR || (isRetailType && CLOTHING_RE.test(contextText));

  const showAmazonLookup = isRetailType || Boolean(String(asinInput || '').trim());
  const showVehicleCompatibility = isAutomotive || Boolean(String(compatibility || '').trim());
  const showMemorabiliaSection = (categoryVisibility.isMemorabiliaCategory && !categoryVisibility.isTradingCardCategory)
    || isMemorabilia
    || Boolean(String(athlete || '').trim() || String(authenticator || '').trim())
    || hasValue('teamOrBand') || hasValue('sportOrGenre') || hasValue('inscription');
  const showWearableControls = isApparelType || isClothingRetail || Boolean(isWearable || isCustomJersey) || hasValue('size');
  const showSizeField = showWearableControls;
  const showCustomJerseyCheckbox = isApparelType || Boolean(isCustomJersey);
  const showPickguardGuitarCheckbox = isInstrumentType || GUITAR_RE.test(contextText) || Boolean(isPickguardSignedGuitar);
  const showInscriptionField = (showMemorabiliaSection && !isCardType) || hasValue('inscription');

  let placeholders = {
    title: 'e.g. Brand Model Product Name Key Feature',
    brand: 'e.g. Sony, DeWalt, Nike, Rawlings',
    productType: 'e.g. Electronics, Home & Kitchen, Tools',
    features: 'Key highlight or selling point 1\nKey highlight or selling point 2\nKey highlight or selling point 3',
    specs: 'Brand: Brand Name\nColor: Black\nCondition: Open Box',
    description: 'Clean, inspected item from a smoke-free environment. Exact item pictured...',
    included: 'Item as pictured with original accessories / packaging where noted.'
  };

  if (RETAIL_PLACEHOLDERS[resolvedType]) {
    placeholders = RETAIL_PLACEHOLDERS[resolvedType];
  } else if (isAutomotive) {
    placeholders = RETAIL_PLACEHOLDERS[ITEM_TYPES.RETAIL_AUTOMOTIVE];
  } else if (isClothingRetail) {
    placeholders = RETAIL_PLACEHOLDERS[ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR];
  } else if (isEquipmentType) {
    placeholders = {
      title: 'e.g. Mike Singletary & Dan Hampton Signed Bears Mini Helmet JSA',
      brand: 'e.g. Riddell, Rawlings, Wilson, Schutt',
      productType: 'e.g. Mini Helmet, Helmet, Football, Baseball, Bat',
      features: 'Hand-signed in bold paint pen on crown / sweet spot\nAuthenticated by JSA with tamper-proof hologram\nStored in a clean, smoke-free collection',
      specs: 'Display / Framing: Unframed\nSignature Location: Crown\nEquipment Model: Riddell Speed Mini Helmet',
      description: 'Hand-signed sports collectible verified by third-party authentication. Please review all photos carefully...',
      included: 'Signed collectible and Certificate of Authenticity (COA) / hologram.'
    };
  } else if (isApparelType) {
    placeholders = {
      title: 'e.g. Brock Bowers Signed Georgia Bulldogs Custom Jersey XL JSA',
      brand: 'e.g. Unbranded (Custom Display) or Mitchell & Ness',
      productType: 'e.g. Jersey, Hat / Cap',
      features: 'Hand-signed on back number with verified COA\nSewn tackle-twill name and numbers\nClean display condition from a smoke-free collection',
      specs: 'Jersey Style: Custom Stitched\nSize: XL\nColorway: Black / Red',
      description: 'Hand-signed jersey verified by third-party authentication. Ideal for framing or display...',
      included: 'Signed jersey and Certificate of Authenticity / hologram.'
    };
  } else if (isInstrumentType) {
    placeholders = {
      title: 'e.g. Taylor Swift Signed Pickguard Display Acoustic Guitar',
      brand: 'e.g. Unbranded (Display) or Remo',
      productType: 'e.g. Pickguard, Guitar, Drumhead',
      features: 'Hand-signed on custom pickguard\nBrand-new non-stage-played display instrument\nAuthenticated with tamper-proof COA',
      specs: 'Guitar Type: Display Acoustic (38")\nSigned Surface: Pickguard\nInk Color: Black Sharpie',
      description: 'Hand-signed display music memorabilia verified by third-party authentication...',
      included: 'Signed display piece and Certificate of Authenticity / hologram.'
    };
  } else if (isMediaType) {
    placeholders = {
      title: 'e.g. Artist Signed Vinyl LP Album Cover JSA',
      brand: 'e.g. Record Label / Publisher',
      productType: 'e.g. Vinyl LP, CD Booklet, Album Flat',
      features: 'Hand-signed directly on album cover / booklet\nVerified third-party authentication\nShipped in rigid protective mailer',
      specs: 'Media Format: Vinyl LP + Disc\nSignature Location: Front Cover',
      description: 'Hand-signed music media collectible stored in a clean smoke-free collection...',
      included: 'Signed media collectible and Certificate of Authenticity.'
    };
  } else if (isPhotoType) {
    placeholders = {
      title: 'e.g. Kirby Smart Signed 8x10 Photo Beckett BAS',
      brand: 'e.g. Photo / Lithograph',
      productType: 'e.g. Photo, Framed Photo, Poster',
      features: 'Crisp high-resolution photograph\nBold hand-signed autograph with COA\nShipped flat with rigid backing and sleeve',
      specs: 'Dimensions: 8x10\nPhoto Finish: Glossy\nDisplay / Framing: Unframed',
      description: 'Hand-signed photo / print verified by third-party authentication...',
      included: 'Signed photo / print and Certificate of Authenticity.'
    };
  } else if (isCardType) {
    placeholders = {
      title: 'e.g. 2023 Panini Prizm Rookie Card PSA 10 Gem Mint',
      brand: 'e.g. Panini, Topps, Bowman, Upper Deck',
      productType: 'e.g. Card, Graded Slab',
      features: 'Authenticated and encapsulated in protective slab\nClean scratch-free case\nShipped in padded rigid mailer',
      specs: 'Card Year: 2023\nCard Set: Panini Prizm\nCard Grade: PSA 10',
      description: 'Authenticated trading card slab stored in a smoke-free collection...',
      included: 'Graded trading card slab in protective sleeve.'
    };
  } else if (isFunkoSignedType) {
    placeholders = {
      title: 'e.g. Signed Funko Pop! #123 Character Name Quote JSA COA',
      brand: 'e.g. Funko, Hot Wheels, McFarlane',
      productType: 'e.g. Funko Pop, Diecast, Bobblehead',
      features: 'Hand-signed on front window in bright paint pen\nIncludes soft Pop protector\nVerified third-party authentication',
      specs: 'Model / Box #: #123\nSignature Location: Front Window\nCase Included: Yes',
      description: 'Hand-signed collectible figure stored in protective display sleeve...',
      included: 'Signed collectible figure in box + protector + COA.'
    };
  } else if (isComicType) {
    placeholders = {
      title: 'e.g. Amazing Spider-Man #300 Signed Stan Lee CGC SS 9.8',
      brand: 'e.g. Marvel, DC, Image, CGC',
      productType: 'e.g. Comic Book, Magazine / Program',
      features: 'Signature Series / Witnessed slabbed collectible\nClean crystal-clear archival case\nShipped securely boxed with padding',
      specs: 'Issue #: #300\nGrade: CGC 9.8\nPage Quality: White',
      description: 'Graded / signed comic book or magazine collectible...',
      included: 'Encapsulated or bagged & boarded issue + certification.'
    };
  } else if (isGameUsedType) {
    placeholders = {
      title: 'e.g. Player Game-Used Cleats / Bat / Event-Worn Locker Tag LOA',
      brand: 'e.g. MeiGray, Fanatics, Steiner, Team Issued',
      productType: 'e.g. Game-Used Gear, Ticket Stub / Credentials',
      features: 'Authentic game-used / event-worn provenance\nShows genuine field / stage use\nVerified with LOA / team hologram',
      specs: 'Provenance Tier: Game-Used / Team Issued\nAuthentication: Full LOA',
      description: 'Authentic game-used or event-worn memorabilia with documented provenance...',
      included: 'Game-used item and Letter of Authenticity / hologram.'
    };
  }

  return {
    resolvedType,
    profileLabel: profile.label,
    isMemorabilia,
    isAutomotive,
    showAmazonLookup,
    showVehicleCompatibility,
    showMemorabiliaSection,
    showWearableControls,
    showSizeField,
    showCustomJerseyCheckbox,
    showPickguardGuitarCheckbox,
    showInscriptionField,
    athleteLabel: (isInstrumentType || isMediaType) ? 'Artist / Signer' : (isComicType ? 'Creator / Artist / Signer' : 'Athlete / Artist / Signer'),
    teamLabel: (isInstrumentType || isMediaType) ? 'Band / Act' : (isFunkoSignedType || isComicType ? 'Franchise / Publisher' : 'Team / Band / Franchise'),
    sportLabel: (isInstrumentType || isMediaType) ? 'Music Genre' : 'Sport / Category',
    placeholders
  };
}
