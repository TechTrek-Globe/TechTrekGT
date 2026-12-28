/**
 * Canonical Photo & Pristine Extraction Normalizer for TechTrek Outpost.
 * Pure ESM (no DOM, no env, no Node built-ins) so both Cloudflare Workers
 * and Vite React components import it directly.
 */
import {
  ITEM_TYPES,
  ITEM_TYPE_PROFILES,
  ALL_ITEM_CATEGORIES,
  INK_COLORS,
  SIGNATURE_LOCATIONS,
  ITEM_COLOR_PRESETS,
  AUTH_TYPES,
  AUTHENTICATORS,
  JERSEY_STYLES,
  PHOTO_DIMENSIONS,
  PHOTO_FINISHES,
  GUITAR_TYPES,
  FRAMING_STATUSES,
  MEDIA_FORMATS,
  resolveItemType,
  normalizeConditionLabel,
  getSmartListingWindow
} from './itemTypeSchema.js';
import {
  cleanDimensionValue,
  deriveSignatureLocationFromItemType,
  formatChildCertsForIncluded,
  validateSignatureLocationForCategory
} from '../../src/utils/aiGuardrails.js';

function cleanStr(val, maxLen = 400) {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Strict URL allowlist for Pristine Auction links (SSRF & scheme guard).
 */
export function isAllowedPristineUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'pristineauction.com' || host === 'www.pristineauction.com';
  } catch (_) {
    return false;
  }
}

/**
 * Pure ESM official cert lookup URL builder (mirrors src/utils/certLookup.js).
 */
export function deriveCertVerificationUrl(authenticator, certNumber) {
  const cleanCert = cleanStr(certNumber, 80).replace(/^#/, '');
  if (!cleanCert) return '';
  const auth = cleanStr(authenticator, 60).toLowerCase();
  if (!auth) return '';

  if (auth.includes('psa')) {
    return `https://www.psacard.com/cert/${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('beckett') || auth.includes('bgs') || auth.includes('bas')) {
    return `https://www.beckett-authentication.com/get-data/${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('jsa') || auth.includes('spence')) {
    return `https://www.spenceloa.com/verify-authenticity/results?certificateNumber=${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('acoa') || auth.includes('autographcoa')) {
    return `https://www.autographcoa.com/cert/${encodeURIComponent(cleanCert)}/`;
  }
  if (auth.includes('sgc')) {
    return `https://www.gosgc.com/cert-code-lookup/${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('cgc')) {
    return `https://www.cgccomics.com/certlookup/${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('fanatics')) {
    return `https://www.fanaticsauthentic.com/verify-authenticity?certNo=${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('tristar')) {
    return `https://www.tristarauthentic.com/verify-authenticity.html?cert=${encodeURIComponent(cleanCert)}`;
  }
  if (auth.includes('upper deck') || auth.includes('uda')) {
    return 'https://www.upperdeck.com/Customer-Care/Memorabilia-Authentication.aspx';
  }
  if (auth.includes('swau')) {
    return 'https://swau.com/pages/verify-your-item';
  }
  if (auth.includes('mlb')) {
    return 'https://www.mlb.com/official-information/authentication';
  }
  if (auth.includes('schwartz')) {
    return 'https://www.schwartzsportsmemorabilia.com/pages/verify-authenticity';
  }
  return '';
}

function snapExact(raw, list) {
  const s = cleanStr(raw, 120);
  if (!s) return '';
  const lower = s.toLowerCase();
  const hit = list.find(item => item.toLowerCase() === lower);
  return hit || '';
}

export function snapCategory(raw, title = '') {
  const s = cleanStr(raw, 80);
  if (!s) return '';
  const exact = snapExact(s, ALL_ITEM_CATEGORIES);
  if (exact) return exact;

  const lower = s.toLowerCase();
  if (/\bcustom\s+(?:stitched\s+)?jersey\b/.test(lower)) return 'Custom Jersey';
  if (/\bjersey\b/.test(lower)) return 'Jersey';
  if (/\bmini\s*helmet\b/.test(lower)) return 'Mini Helmet';
  if (/\bhelmet\b/.test(lower)) return 'Helmet';
  if (/\bbaseball\b/.test(lower)) return 'Baseball';
  if (/\bfootball\b/.test(lower)) return 'Football';
  if (/\bbasketball\b/.test(lower)) return 'Basketball';
  if (/\bframed\s*photo\b/.test(lower)) return 'Framed Photo';
  if (/\bphoto|photograph\b/.test(lower)) return 'Photo';
  if (/\bposter|print|lithograph\b/.test(lower)) return 'Poster';
  if (/\bpick\s*guard\b/.test(lower)) return 'Pickguard';
  if (/\bguitar\b/.test(lower)) return /\bunsigned|non-signed\b/.test(lower) ? 'Guitars & Amps (Non-Signed)' : 'Guitar';
  if (/\balbum\s*flat\b/.test(lower)) return 'Album Flat';
  if (/\bvinyl|cd\b/.test(lower)) return 'CD / Vinyl';
  if (/\bdrum\s*head\b/.test(lower)) return 'Drumhead';
  if (/\bdrum\s*stick\b/.test(lower)) return 'Drum Stick';
  if (/\bfunko\b/.test(lower)) return 'Funko Pop';
  if (/\bdie-?cast\b/.test(lower)) return 'Diecast';
  if (/\bbobblehead|figurine\b/.test(lower)) return 'Bobblehead / Figurine';
  if (/\bcomic\b/.test(lower)) return 'Comic Book';
  if (/\bmagazine|program\b/.test(lower)) return 'Magazine / Program';
  if (/\btrading\s*card|sports\s*card|slab\b/.test(lower)) return 'Card';
  if (/\btrunks|shorts\b/.test(lower)) return 'Trunks / Shorts';
  if (/\bhat|cap\b/.test(lower)) return 'Hat / Cap';
  if (/\bticket|credential\b/.test(lower)) return 'Ticket Stub / Credentials';
  if (/\bglove\b/.test(lower)) return 'Glove';
  if (/\bmask\b/.test(lower)) return 'Mask';
  if (/\bpuck\b/.test(lower)) return 'Puck';
  if (/\bbat\b/.test(lower)) return 'Bat';

  // Fallback to title if category string was generic
  if (title && /^(memorabilia|collectible|sports memorabilia|autograph)$/i.test(s)) {
    return 'Other Memorabilia';
  }
  return s;
}

export function snapAuthenticator(raw) {
  const s = cleanStr(raw, 80);
  if (!s) return '';
  const exact = snapExact(s, AUTHENTICATORS);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/psa/.test(lower)) return 'PSA';
  if (/beckett|\bbas\b|\bbgs\b/.test(lower)) return 'Beckett';
  if (/jsa|spence/.test(lower)) return 'JSA';
  if (/acoa|autographcoa/.test(lower)) return 'ACOA';
  if (/fanatics/.test(lower)) return 'Fanatics';
  if (/upper\s*deck|\buda\b/.test(lower)) return 'Upper Deck';
  if (/tristar/.test(lower)) return 'Tristar';
  if (/steiner/.test(lower)) return 'Steiner';
  if (/schwartz/.test(lower)) return 'Schwartz';
  if (/meigray/.test(lower)) return 'MeiGray';
  if (/sgc/.test(lower)) return 'SGC';
  if (/cgc/.test(lower)) return 'CGC';
  if (/mlb/.test(lower)) return 'MLB Auth';
  if (/nfl/.test(lower)) return 'NFL Auth';
  if (/nba/.test(lower)) return 'NBA Auth';
  return s;
}

export function snapAuthType(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, AUTH_TYPES);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/witness|in\s+the\s+presence|\bitp\b/.test(lower)) return 'Witnessed';
  if (/full\s*loa|letter\s+of\s+authenticity|\bloa\b/.test(lower)) return 'Full LOA';
  if (/hologram\s+only/.test(lower)) return 'Hologram Only';
  if (/sticker\s+only/.test(lower)) return 'Sticker Only';
  if (/team|league|holo/.test(lower)) return 'Team / League Holo';
  if (/slab|graded|encapsulated/.test(lower)) return 'Graded Slab';
  if (/basic|cert\s+card|coa/.test(lower)) return 'Basic Cert';
  if (/uncert|none|no\s+coa/.test(lower)) return 'Uncertified';
  return s;
}

export function snapInkColor(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, INK_COLORS);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/silver/.test(lower)) return 'Silver Paint Pen';
  if (/gold/.test(lower)) return 'Gold Paint Pen';
  if (/white/.test(lower)) return 'White Paint Pen';
  if (/red/.test(lower)) return 'Red Paint Pen';
  if (/ballpoint|pen/.test(lower) && /blue/.test(lower)) return 'Blue Ballpoint';
  if (/blue/.test(lower)) return 'Blue Sharpie';
  if (/black/.test(lower)) return 'Black Sharpie';
  return s;
}

export function snapSignatureLocation(raw, context = {}) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  let resolved = '';
  const exact = snapExact(s, SIGNATURE_LOCATIONS);
  if (exact) {
    resolved = exact;
  } else {
    const lower = s.toLowerCase();
    if (/sweet\s*spot/.test(lower)) resolved = 'Sweet Spot';
    else if (/side\s*panel|\bside\b/.test(lower)) resolved = 'Side Panel';
    else if (/front\s*panel|\bfront\b|\bvisor\b|\bbill\b|\bbrim\b/.test(lower)) resolved = 'Front Panel';
    else if (/crown|\btop\b/.test(lower)) resolved = 'Crown';
    else if (/barrel/.test(lower)) resolved = 'Barrel';
    else if (/back\s*number|jersey\s*number|\bnumber\b/.test(lower)) resolved = 'Number';
    else if (/pick\s*guard/.test(lower)) resolved = 'Pickguard';
    else if (/guitar\s*body|\bbody\b/.test(lower)) resolved = 'Guitar Body';
    else if (/head\s*stock/.test(lower)) resolved = 'Headstock';
    else if (/cd\s*insert|\binsert\b/.test(lower)) resolved = 'CD Insert';
    else if (/booklet/.test(lower)) resolved = 'Front Booklet';
    else if (/album\s*cover|jacket|sleeve|\bcover\b/.test(lower)) resolved = 'Album Cover';
    else if (/on[- ]?card/.test(lower)) resolved = 'On-Card';
    else if (/sticker/.test(lower)) resolved = 'Sticker Auto';
    else resolved = s;
  }
  if (context && (context.itemType || context.category || context.itemSubtype)) {
    const check = validateSignatureLocationForCategory(resolved, context);
    if (!check.ok) return '';
  }
  return resolved;
}

export function snapItemColor(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, ITEM_COLOR_PRESETS);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/royal/.test(lower) && /blue/.test(lower)) return 'Royal Blue';
  if (/navy/.test(lower)) return 'Navy';
  if (/forest/.test(lower) && /green/.test(lower)) return 'Forest Green';
  if (/natural|wood/.test(lower)) return 'Natural / Wood';
  if (/sunburst/.test(lower)) return 'Sunburst';
  if (/multi/.test(lower)) return 'Multi-Color';
  if (/grey|gray|charcoal|slate/.test(lower)) return 'Gray';
  if (/chrome/.test(lower)) return 'Chrome';
  if (/camo/.test(lower)) return 'Camo';
  if (/matte\s*black|\bblack\b/.test(lower)) return 'Black';
  const simple = ITEM_COLOR_PRESETS.find(c => lower === c.toLowerCase() || lower.startsWith(`${c.toLowerCase()} `) || lower.endsWith(` ${c.toLowerCase()}`));
  return simple || s;
}

export function snapJerseyStyle(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, JERSEY_STYLES);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/custom/.test(lower)) return 'Custom Stitched';
  if (/game[- ]?used|team[- ]?issued/.test(lower)) return 'Game-Used / Team-Issued';
  if (/authentic|on[- ]?field|elite|vapor/.test(lower)) return 'Authentic / On-Field';
  if (/replica|swingman|game\s+jersey/.test(lower)) return 'Replica / Swingman';
  return s;
}

export function snapPhotoFinish(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, PHOTO_FINISHES);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/gloss/.test(lower)) return 'Glossy';
  if (/matte|satin/.test(lower)) return 'Matte';
  if (/canvas/.test(lower)) return 'Canvas';
  if (/litho|print/.test(lower)) return 'Lithograph / Print';
  return s;
}

export function snapGuitarType(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, GUITAR_TYPES);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/pick\s*guard/.test(lower)) return 'Pickguard Only';
  if (/drum\s*head/.test(lower)) return 'Drumhead (14")';
  if (/drum\s*stick/.test(lower)) return 'Drum Stick Pair';
  if (/electric|strat|tele|les\s*paul/.test(lower)) return 'Electric Guitar';
  if (/38|display/.test(lower) && /acoustic/.test(lower)) return 'Display Acoustic (38")';
  if (/acoustic/.test(lower)) return 'Full-Size Acoustic';
  return s;
}

export function snapFramingStatus(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, FRAMING_STATUSES);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/framed/.test(lower) && /mat/.test(lower)) return 'Framed + Matted';
  if (/framed/.test(lower)) return 'Framed';
  if (/acrylic|display\s*case/.test(lower)) return 'UV Acrylic Case';
  if (/ball\s*cube|cube/.test(lower)) return 'Ball Cube';
  if (/slab|top\s*loader/.test(lower)) return 'Slab / Top Loader';
  if (/unframed|loose|raw/.test(lower)) return 'Unframed';
  return s;
}

export function snapMediaFormat(raw) {
  const s = cleanStr(raw, 60);
  if (!s) return '';
  const exact = snapExact(s, MEDIA_FORMATS);
  if (exact) return exact;
  const lower = s.toLowerCase();
  if (/album\s*flat|12x12/.test(lower)) return '12x12 Album Flat';
  if (/cd\s*insert|\binsert\b/.test(lower)) return 'CD Insert';
  if (/booklet/.test(lower)) return 'CD Booklet';
  if (/jewel\s*case/.test(lower)) return 'Jewel Case + CD';
  if (/vinyl|lp/.test(lower) && /disc|record/.test(lower)) return 'Vinyl LP + Disc';
  if (/vinyl|lp|jacket|sleeve/.test(lower)) return 'Vinyl LP Jacket';
  if (/poster/.test(lower)) return 'Concert Poster';
  return s;
}

/**
 * Normalizes any extracted Photo Vision or Pristine Auction payload into a
 * canonical Outpost shape with snapped enums, unified `color` key, derived
 * `item_type`, and auto-generated `cert_verification_url`.
 *
 * @param {object} raw
 * @param {{ isVinescout?: boolean }} [options]
 * @returns {object}
 */
export function normalizeExtractedItemPayload(raw = {}, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const specsMap = (src.specs && typeof src.specs === 'object' && !Array.isArray(src.specs)) ? src.specs : {};
  const pickSpec = (...names) => {
    for (const target of names) {
      const targetLower = target.toLowerCase();
      for (const [k, v] of Object.entries(specsMap)) {
        if (String(k || '').trim().toLowerCase() === targetLower && cleanStr(v, 160)) {
          return cleanStr(v, 160);
        }
      }
    }
    return '';
  };

  const title = cleanStr(src.title || src.item_name || '', 160);
  const rawCategory = cleanStr(src.category || src.product_type || '', 80);
  const category = snapCategory(rawCategory, title);

  const authenticator = snapAuthenticator(src.authenticator || pickSpec('Authenticator', 'Authentication') || '');
  const certNumber = cleanStr(src.cert_number || pickSpec('Cert #', 'Cert Number', 'Certificate Number') || '', 80).replace(/^#/, '');
  const athlete = cleanStr(src.athlete || src.athlete_person || pickSpec('Signer', 'Athlete', 'Subject') || '', 120);
  const inscription = cleanStr(src.inscription || src.inscriptions || pickSpec('Inscription', 'Inscriptions') || '', 120);
  const hasAutographSignal = Boolean(
    src.is_signed_detected || athlete || authenticator || certNumber || inscription ||
    /\b(signed|autograph|autographed|inscribed)\b/i.test(title)
  );

  let resolvedType = cleanStr(src.item_type || '', 60);
  if (!ITEM_TYPE_PROFILES[resolvedType]) {
    resolvedType = resolveItemType(category, title, Boolean(options.isVinescout));
  }
  const profile = ITEM_TYPE_PROFILES[resolvedType] || ITEM_TYPE_PROFILES[ITEM_TYPES.GENERAL_RESALE];

  const finalCategory = category || profile.categories[0] || '';
  const authType = snapAuthType(src.auth_type || pickSpec('Auth Type', 'Authentication Tier') || '');
  const certVerificationUrl = cleanStr(src.cert_verification_url || '', 300) ||
    deriveCertVerificationUrl(authenticator, certNumber);

  // Reconcile `item_color` / `base_color` / `specs['Color']` -> canonical `color`
  const color = snapItemColor(
    src.color || src.item_color || src.base_color || src.primary_color ||
    pickSpec('Color', 'Item Color', 'Helmet Color', 'Jersey Color', 'Base Color')
  );
  const inkColor = snapInkColor(
    src.ink_color || src.pen_color || src.ink ||
    pickSpec('Ink Color', 'Pen Color', 'Ink / Pen Color', 'Autograph Color', 'Ink')
  );
  const mediaFormat = snapMediaFormat(src.media_format || pickSpec('Media Format') || '');
  const sigContext = {
    specs: specsMap,
    item_subtype: src.item_subtype,
    category: finalCategory,
    title,
    media_format: mediaFormat
  };
  const sigCategoryCtx = {
    itemType: resolvedType,
    category: finalCategory,
    itemSubtype: cleanStr(src.item_subtype || '', 80)
  };
  const signatureLocation = deriveSignatureLocationFromItemType(
    snapSignatureLocation(
      src.signature_location || src.sig_location || src.autograph_location ||
      pickSpec('Signature Location', 'Autograph Location', 'Signed Location', 'Signed Surface'),
      sigCategoryCtx
    ),
    sigContext
  );
  const signedSurface = deriveSignatureLocationFromItemType(
    snapSignatureLocation(src.signed_surface || pickSpec('Signed Surface', 'Signature Location') || '', sigCategoryCtx) || signatureLocation,
    sigContext
  );
  const jerseyStyle = snapJerseyStyle(src.jersey_style || pickSpec('Jersey Style') || '');
  const photoFinish = snapPhotoFinish(src.photo_finish || pickSpec('Photo Finish') || '');
  const guitarType = snapGuitarType(src.guitar_type || pickSpec('Guitar Type', 'Instrument Type') || '');
  const framingStatus = snapFramingStatus(src.framing_status || pickSpec('Display / Framing', 'Framing', 'Framing Status') || '');

  let dimensions = cleanDimensionValue(cleanStr(src.dimensions || '', 60));
  if (resolvedType === ITEM_TYPES.AUTOGRAPHED_PHOTO_PRINT && dimensions) {
    const dimSnap = snapExact(dimensions.replace(/\s+/g, ''), PHOTO_DIMENSIONS);
    if (dimSnap) dimensions = cleanDimensionValue(dimSnap);
  }

  const rawCondition = cleanStr(src.item_condition || src.condition || '', 60);
  const condition = normalizeConditionLabel(rawCondition) || (profile.isMemorabilia ? 'Like New' : 'New / Unopened');

  const allowsWearable = resolvedType === ITEM_TYPES.AUTOGRAPHED_APPAREL || resolvedType === ITEM_TYPES.RETAIL_CLOTHING_FOOTWEAR;
  const allowsPickguard = resolvedType === ITEM_TYPES.AUTOGRAPHED_MUSIC_INSTRUMENT || resolvedType === ITEM_TYPES.RETAIL_MUSIC_PRO_AUDIO;
  const isAutomotive = resolvedType === ITEM_TYPES.RETAIL_AUTOMOTIVE;

  const isCustomJersey = resolvedType === ITEM_TYPES.AUTOGRAPHED_APPAREL
    ? Boolean(src.is_custom_jersey || jerseyStyle === 'Custom Stitched' || finalCategory === 'Custom Jersey')
    : false;
  const isWearable = allowsWearable ? Boolean(src.is_wearable ?? true) : false;
  const isPickguardGuitar = allowsPickguard
    ? Boolean(src.is_pickguard_guitar || signedSurface === 'Pickguard' || guitarType === 'Pickguard Only')
    : false;

  const specs = {};
  if (src.specs && typeof src.specs === 'object' && !Array.isArray(src.specs)) {
    for (const [k, v] of Object.entries(src.specs)) {
      const ck = cleanStr(k, 80);
      const cv = cleanStr(v, 240);
      if (ck && cv && !/^(n\/a|none|unknown)$/i.test(cv)) {
        specs[ck] = cv;
      }
    }
  }
  const upc = cleanStr(src.upc || '', 40);
  if (upc && !specs.UPC) specs.UPC = upc;
  if (color && !specs.Color) specs.Color = color;
  if (dimensions && !specs.Dimensions) specs.Dimensions = dimensions;
  if (inkColor && !specs['Ink Color']) specs['Ink Color'] = inkColor;
  if (signatureLocation && !specs['Signature Location']) specs['Signature Location'] = signatureLocation;
  if (jerseyStyle && !specs['Jersey Style']) specs['Jersey Style'] = jerseyStyle;

  const features = Array.isArray(src.features)
    ? Array.from(new Set(src.features.map(f => cleanStr(f, 200)).filter(Boolean))).slice(0, 8)
    : [];

  const imageUrls = Array.from(new Set(
    [
      ...(Array.isArray(src.image_urls) ? src.image_urls : []),
      src.image_url
    ]
      .map(u => String(u || '').trim())
      .filter(u => /^https?:\/\//i.test(u))
  ));

  const keepMemFields = profile.isMemorabilia || hasAutographSignal;

  const childCertsFormatted = formatChildCertsForIncluded(src.child_certs, certNumber);
  const baseIncludedInSale = cleanStr(src.included_in_sale || '', 160);
  const includedInSale = [baseIncludedInSale, childCertsFormatted]
    .filter(Boolean)
    .filter((part, idx, arr) => idx === 0 || !arr[0].toLowerCase().includes(part.toLowerCase()))
    .join('; ')
    .slice(0, 320);

  return {
    title,
    item_name: title,
    item_type: resolvedType,
    item_type_label: profile.label,
    category: finalCategory,
    product_type: finalCategory,
    item_subtype: cleanStr(src.item_subtype || '', 80),
    sport_genre: cleanStr(src.sport_genre || '', 60),
    athlete: keepMemFields ? athlete : '',
    athlete_person: keepMemFields ? athlete : '',
    team_or_band: keepMemFields ? cleanStr(src.team_or_band || '', 80) : '',
    inscription: keepMemFields ? inscription : '',
    authenticator: keepMemFields ? authenticator : '',
    auth_type: keepMemFields ? authType : '',
    cert_number: keepMemFields ? certNumber : '',
    cert_verification_url: keepMemFields ? certVerificationUrl : '',
    is_signed_detected: hasAutographSignal,
    brand: cleanStr(src.brand || '', 80),
    model: cleanStr(src.model || '', 80),
    upc,
    color,
    colorway: cleanStr(src.colorway || '', 80),
    jersey_style: jerseyStyle,
    jersey_number: cleanStr(src.jersey_number || '', 20),
    size: allowsWearable ? cleanStr(src.size || '', 30) : '',
    dimensions,
    equipment_model: cleanStr(src.equipment_model || '', 80),
    ink_color: inkColor,
    signature_location: signatureLocation,
    signed_surface: signedSurface,
    case_included: Boolean(src.case_included),
    guitar_type: guitarType,
    instrument_finish: cleanStr(src.instrument_finish || '', 60),
    media_format: mediaFormat,
    album_title: cleanStr(src.album_title || '', 120),
    media_included: Boolean(src.media_included),
    photo_finish: photoFinish,
    framing_status: framingStatus,
    frame_dimensions: cleanDimensionValue(cleanStr(src.frame_dimensions || '', 60)),
    card_year: cleanStr(src.card_year || '', 10),
    card_set: cleanStr(src.card_set || '', 80),
    card_number: cleanStr(src.card_number || '', 30),
    parallel_serial: cleanStr(src.parallel_serial || '', 60),
    card_grade: cleanStr(src.card_grade || '', 30),
    auto_grade: cleanStr(src.auto_grade || '', 30),
    item_condition: condition,
    condition,
    condition_header: cleanStr(src.condition_header || '', 120),
    condition_subheader: cleanStr(src.condition_subheader || '', 240),
    condition_notes: cleanStr(src.condition_notes || src.condition_subheader || '', 400),
    included_in_sale: includedInSale,
    child_certs: Array.isArray(src.child_certs) ? src.child_certs : [],
    compatibility: isAutomotive ? cleanStr(src.compatibility || '', 400) : '',
    is_wearable: isWearable,
    is_custom_jersey: isCustomJersey,
    is_pickguard_guitar: isPickguardGuitar,
    source_vendor: cleanStr(src.source_vendor || '', 60),
    source_lot_ref: cleanStr(src.source_lot_ref || '', 60),
    source_url: cleanStr(src.source_url || '', 300),
    best_listing_window: cleanStr(src.best_listing_window || '', 120) ||
      getSmartListingWindow(resolvedType, finalCategory, cleanStr(src.sport_genre || '', 60), title),
    image_url: imageUrls[0] || '',
    image_urls: imageUrls,
    features,
    specs,
    description: cleanStr(src.description || '', 500),
    confidence_notes: cleanStr(src.confidence_notes || '', 300)
  };
}
