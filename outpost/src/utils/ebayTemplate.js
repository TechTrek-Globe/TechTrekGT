/**
 * eBay HTML Listing Generator for Outpost Tracker
 * Generates an advanced dark-theme, modular card layout compatible with
 * eBay Sell Inventory API and Outpost inventory schema.
 */
import { resolveDefaultItemCondition, resolveDefaultConditionNotes, isAuthenticUsedMemorabilia } from './itemCategories.js';

const BRAND_PLACEHOLDER_SET = new Set(['unbranded', 'unknown', 'n/a', 'na', 'none', 'no brand', 'does not apply', 'not applicable']);

/**
 * Returns a trimmed real brand value, or '' when null/empty/placeholder
 * (Unbranded, Unknown, N/A, NA, None, No Brand, case-insensitive).
 */
export function cleanBrandValue(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (BRAND_PLACEHOLDER_SET.has(s.toLowerCase())) return '';
  return s;
}

/**
 * Strips internal warehouse, auction lot, invoice, and tracking metadata
 * (e.g., 'Inventory tracked: Lot #12862710, Item #8183938', 'Lot #12862710 · Item #8183938',
 * Amazon order IDs, ASINs, etc.) from public-facing listing copy.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripInternalTrackingNotes(text) {
  if (!text || typeof text !== 'string') return '';

  let cleaned = text;

  // 1. Remove explicit 'Inventory tracked: ...' blocks (up to period, pipe, or newline)
  cleaned = cleaned.replace(/Inventory\s+tracked\s*:[^.\n\r|]*(?:\.|$)/gi, '');
  cleaned = cleaned.replace(/Inventory\s+tracked\s*:?[^\n\r|]*/gi, '');

  // 2. Remove 'Lot #... · Item #...' or 'Lot #..., Item #...' or standalone 'Lot #...'
  cleaned = cleaned.replace(/Lot\s*#?\s*\d+\s*[·•,;&|/-]?\s*(?:Item\s*#?\s*\d+)?/gi, '');

  // 3. Remove standalone 'Item #...' (when followed by numbers, e.g. Item #8183938)
  cleaned = cleaned.replace(/Item\s*#\s*\d+/gi, '');

  // 4. Remove internal Amazon/Vine order IDs, Pristine lot/invoice/bin/SKU refs, and ASIN markers
  cleaned = cleaned.replace(/\bPristine\s+(?:Auction\s+)?Lot\s*#?\s*[A-Z0-9-]+/gi, '');
  cleaned = cleaned.replace(/\bInv(?:oice)?\s*#?\s*[A-Z0-9-]+/gi, '');
  cleaned = cleaned.replace(/\bBin\s*:?\s*[A-Z0-9-]+\b/gi, '');
  cleaned = cleaned.replace(/\bSKU\s*:?\s*OP-[A-Z0-9-]+\b/gi, '');
  cleaned = cleaned.replace(/Order\s*ID\s*:?\s*[\d-]+/gi, '');
  cleaned = cleaned.replace(/\bASIN\s*:?\s*B0[A-Z0-9]{8}\b/gi, '');
  cleaned = cleaned.replace(/Imported\s+via\s+VineScout/gi, '');
  cleaned = cleaned.replace(/Sold\s+on\s+eBay[^\n\r|]*/gi, '');

  // 5. Clean up dangling delimiters like ' · ', ' | ', ' - ', leading/trailing commas, multiple spaces
  cleaned = cleaned
    .split('\n')
    .map(line => {
      let l = line.trim();
      l = l.replace(/^[\s|·•,;:/-]+|[\s|·•,;:/-]+$/g, '').trim();
      l = l.replace(/[\s|·•,;:/-]*[|·•][\s|·•,;:/-]*/g, ' · ').trim();
      l = l.replace(/^[\s|·•,;:/-]+|[\s|·•,;:/-]+$/g, '').trim();
      return l;
    })
    .filter(Boolean)
    .join('\n')
    .trim();

  return cleaned;
}

/**
 * Escapes unsafe characters for HTML/XML text nodes and attribute values.
 *
 * @param {*} val
 * @returns {string}
 */
export function escapeHtml(val) {
  if (val == null) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const EBAY_EPS_IMG_SRC_RE = /^https?:\/\/i\.ebayimg\.com\/[^\s"'<>]+$/i;
const URL_IN_TEXT_RE = /(?:https?|ftp):\/\/[^\s<>"')\]}]+|(?:mailto|tel):[^\s<>"')\]}]+/gi;
const WWW_IN_TEXT_RE = /\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"')\]}]*)?/gi;
const BARE_DOMAIN_IN_TEXT_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|co|us|info|biz|shop|store|app|dev|gov|edu|tv|me|gg)(?:[/?#][^\s<>"')\]}]*)?(?=$|[\s.,;:!?)}\]])/gi;
const EMAIL_IN_TEXT_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_IN_TEXT_RE = /(?<!\d)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}(?!\d)/g;
const OFF_PLATFORM_CONTACT_RE = /\b(?:(?:text|call|dm|email|contact|message|reach)\s+(?:me|us)\s+(?:at|on|via)\b[^\n\r<.;!?]*|(?:venmo|zelle|cash\s*app|whatsapp|telegram|signal|instagram|snapchat)\b\s*[:@]?\s*[^\s<,.;!?)]*)/gi;

function isPolicyTriggerText(str) {
  const plain = String(str || '').replace(/<[^>]*>/g, '').trim();
  if (!plain) return true;
  if (/(?:https?|ftp):\/\/|(?:mailto|tel):|\bwww\./i.test(plain)) return true;
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(plain)) return true;
  if (/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|co|us|info|biz|shop|store|app|dev|gov|edu|tv|me|gg)(?:[/?#]|$|\b)/i.test(plain)) return true;
  return false;
}

function scrubOffEbayTextNode(text) {
  if (!text) return text;
  let cleaned = text;
  cleaned = cleaned.replace(EMAIL_IN_TEXT_RE, '');
  cleaned = cleaned.replace(URL_IN_TEXT_RE, '');
  cleaned = cleaned.replace(WWW_IN_TEXT_RE, '');
  cleaned = cleaned.replace(BARE_DOMAIN_IN_TEXT_RE, '');
  cleaned = cleaned.replace(PHONE_IN_TEXT_RE, '');
  cleaned = cleaned.replace(OFF_PLATFORM_CONTACT_RE, '');
  if (cleaned !== text) {
    cleaned = cleaned
      .replace(/\(\s*(?:Verify|Link|URL|Website|Email|Call|Text|Contact)?\s*:?\s*\)/gi, '')
      .replace(/\b(?:at|on|via|visit)\s+(?=[.,;:!?)}\]]|$)/gi, '')
      .replace(/ {2,}/g, ' ')
      .replace(/ +([.,;:!?])/g, '$1');
  }
  return cleaned;
}

/**
 * Strips off-eBay policy triggers (anchors, external URLs, www. links, bare domains,
 * emails, phone numbers, and off-platform contact strings) while preserving clean
 * listing HTML layout, inline styles, and eBay-hosted i.ebayimg.com <img> tags.
 *
 * @param {string} raw
 * @returns {string}
 */
export function stripOffEbayPolicyTriggers(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let out = raw;

  // 1. Strip vocab="https://..." RDFa attributes that embed off-eBay URLs
  out = out.replace(/\s+vocab\s*=\s*(?:'https?:\/\/[^']*'|"https?:\/\/[^"]*"|https?:\/\/[^\s>]+)/gi, '');

  // 2. Neutralize <a href="...">...</a>: keep safe visible text, drop href and URL-like labels
  out = out.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, (_match, inner) => {
    if (isPolicyTriggerText(inner)) return '';
    return inner;
  });
  // Drop any stray unclosed/orphan <a> or </a> tags
  out = out.replace(/<\/?a\b[^>]*>/gi, '');

  // 3. Protect only eBay-hosted EPS <img src="https://i.ebayimg.com/..."> tags; strip non-eBay img src
  const protectedTags = [];
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const srcVal = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '').trim() : '';
    if (srcVal && EBAY_EPS_IMG_SRC_RE.test(srcVal)) {
      const normalizedTag = tag.replace(/\bsrc\s*=\s*(["']?)http:\/\//i, 'src=$1https://');
      const idx = protectedTags.push(normalizedTag) - 1;
      return `\uE000IMG${idx}\uE001`;
    }
    return '';
  });

  // 4. Tokenize remaining HTML tags so text-level regexes never corrupt inline styles or attributes
  const htmlTags = [];
  out = out.replace(/<!--[\s\S]*?-->|<[^>]+>/g, (tag) => {
    const idx = htmlTags.push(tag) - 1;
    return `\uE000TAG${idx}\uE001`;
  });

  // 5. Scrub off-eBay URLs, domains, emails, phones, and contact phrases inside visible text only
  out = out
    .split(/(\uE000(?:IMG|TAG)\d+\uE001)/)
    .map((part) => (part.startsWith('\uE000') ? part : scrubOffEbayTextNode(part)))
    .join('');

  // 6. Restore protected HTML tags and eBay-hosted <img> tags
  out = out.replace(/\uE000TAG(\d+)\uE001/g, (_m, i) => htmlTags[Number(i)] ?? '');
  out = out.replace(/\uE000IMG(\d+)\uE001/g, (_m, i) => protectedTags[Number(i)] ?? '');

  return out;
}

/**
 * Strict HTML allowlist sanitization for listing templates and AI-generated copy.
 * Strips active scripts, iframes, embed/object tags, inline event handlers (on*),
 * dangerous URI schemes, and off-eBay policy triggers while preserving safe layout formatting.
 *
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeListingHtml(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let out = raw;
  // 1. Strip dangerous tags and their contents
  out = out.replace(/<\s*(?:script|style|iframe|object|embed|applet|form|svg|math)\b[^>]*>[\s\S]*?<\s*\/\s*(?:script|style|iframe|object|embed|applet|form|svg|math)\s*>/gi, '');
  // 2. Strip standalone or self-closing disallowed tags
  out = out.replace(/<\s*\/?\s*(?:script|style|iframe|object|embed|applet|form|input|button|textarea|select|link|meta|base|svg|math|frame|frameset)\b[^>]*>/gi, '');
  // 3. Strip all inline on* event handler attributes
  out = out.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi, '');
  // 4. Strip dangerous URI schemes from href/src/action
  out = out.replace(/\s+(?:href|src|action)\s*=\s*(?:['"]\s*(?:javascript|vbscript|data):[^'"]*['"]|[^\s>]*(?:javascript|vbscript):[^\s>]*)/gi, '');
  // 5. Strip expression() or url(javascript:...) in style attributes
  out = out.replace(/style\s*=\s*(['"])(?:(?!\1)[\s\S])*?(?:expression\(|url\s*\(\s*['"]?\s*javascript:)(?:(?!\1)[\s\S])*?\1/gi, '');
  // 6. Strip off-eBay URLs, <a href> links, bare domains, emails, and off-platform contact strings
  out = stripOffEbayPolicyTriggers(out);
  // 7. Zero em-dash invariant
  out = out.replace(/[\u2014\u2013]/g, '-');
  return out.trim();
}

/**
 * Shared pure ESM sanitizer for every outbound eBay listing description path
 * (listingDescription and product.description) and frontend template previews.
 *
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeEbayDescription(raw) {
  return sanitizeListingHtml(raw);
}

/**
 * Resolves high-level item category bucket for tailored SEO hooks and packaging notes.
 */
function detectEbayTemplateCategory(item = {}, parsedAttrs = {}) {
  const text = [
    item.category,
    item.productType,
    item.product_type,
    item.sportOrGenre,
    item.sport_genre,
    item.title,
    item.item_name,
    parsedAttrs.category,
    parsedAttrs.product_type
  ].filter(Boolean).join(' ').toLowerCase();

  if (/\b(guitar|pickguard|acoustic|electric guitar)\b/.test(text)) return 'guitar';
  if (/\b(cd|vinyl|lp|album|drumhead|drum head|music|concert|band|record)\b/.test(text)) return 'music';
  if (/\b(jersey|shirt|t-shirt|hoodie|jacket|hat|cap|apparel|sweatshirt|vest)\b/.test(text)) return 'apparel';
  if (/\b(baseball|football|basketball|hockey|puck|helmet|mini helmet|golf|soccer|sports|card)\b/.test(text)) return 'sports';
  if (/\b(glass|vase|crystal|milk glass|fenton|pyrex|ceramic|porcelain|pottery|antique|vintage)\b/.test(text)) return 'vintage_glass';
  if (/\b(drill|driver|saw|wrench|tool|dewalt|milwaukee|makita|ryobi|bosch|utv|atv|windshield|automotive|hardware)\b/.test(text)) return 'tools';
  if (/\b(headphone|earbud|speaker|camera|lens|laptop|tablet|monitor|router|keyboard|mouse|electronics|sony|apple|samsung|bose|canon|nikon|gopro)\b/.test(text)) return 'electronics';
  return 'general';
}

/**
 * Truncates text cleanly on a word boundary to stay strictly under maxChars.
 */
function truncateAtWordBoundary(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const slice = clean.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(maxChars * 0.45)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

/**
 * Normalizes prose for paragraph-level deduplication.
 */
export function normalizeParagraphForDedupe(text) {
  return String(text == null ? '' : text)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true if candidate duplicates any text in existingTexts
 * (exact match >=20 chars, containment >=40 chars, or >=85% token overlap on >=8-word paragraphs).
 */
export function isDuplicateParagraph(candidate, existingTexts = []) {
  const candNorm = normalizeParagraphForDedupe(candidate);
  if (!candNorm || candNorm.length < 20) return false;
  const candWords = candNorm.split(' ').filter(Boolean);
  const candSet = new Set(candWords);

  for (const raw of existingTexts) {
    const refNorm = normalizeParagraphForDedupe(raw);
    if (!refNorm || refNorm.length < 20) continue;
    if (candNorm === refNorm) return true;
    const shorter = candNorm.length <= refNorm.length ? candNorm : refNorm;
    const longer = candNorm.length <= refNorm.length ? refNorm : candNorm;
    if (shorter.length >= 40 && longer.includes(shorter)) return true;

    const refWords = refNorm.split(' ').filter(Boolean);
    if (candWords.length >= 8 && refWords.length >= 8) {
      const refSet = new Set(refWords);
      let overlap = 0;
      for (const w of candSet) {
        if (refSet.has(w)) overlap += 1;
      }
      const ratio = overlap / Math.min(candSet.size, refSet.size);
      if (ratio >= 0.85) return true;
    }
  }
  return false;
}

/**
 * Builds a category-tailored ~160-character SEO lead hook for Block 1 <span property="description">.
 */
function buildCategorySeoHook(ctx) {
  const {
    title,
    brand,
    model,
    athlete,
    teamOrBand,
    size,
    condition,
    isAutographed,
    isCustomJersey,
    isPickguardSignedGuitar,
    authentication,
    categoryBucket
  } = ctx;

  const authShort = authentication?.provider
    ? ` with ${authentication.provider}${authentication.certNumber && authentication.certNumber !== 'N/A' ? ` #${authentication.certNumber}` : ''} authentication`
    : '';
  const condClean = (condition || 'Excellent').replace(/\s*\/\s*/g, ' / ');
  const brandPrefix = brand && brand.toLowerCase() !== 'unbranded' ? `${brand} ` : '';
  const subjectName = athlete || title;

  let hook = '';
  if (isPickguardSignedGuitar) {
    hook = `${subjectName} hand-signed custom insert pickguard mounted on a new 38-inch display acoustic guitar${authShort}. Ready for wall display.`;
  } else if (isCustomJersey) {
    hook = `${subjectName} hand-signed ${teamOrBand ? `${teamOrBand} ` : ''}custom stitched jersey${size ? ` (${size})` : ''}${authShort}. Clean display piece shipped protected.`;
  } else if (isAutographed && (categoryBucket === 'music' || categoryBucket === 'guitar')) {
    hook = `${subjectName} hand-signed ${teamOrBand ? `${teamOrBand} ` : ''}music collectible${authShort}. Genuine memorabilia packed safely with tracking.`;
  } else if (isAutographed) {
    hook = `${subjectName} hand-signed ${teamOrBand ? `${teamOrBand} ` : ''}collectible${authShort}. Verified memorabilia carefully packed and shipped fast.`;
  } else if (categoryBucket === 'electronics') {
    hook = `${brandPrefix}${model || title} in ${condClean.toLowerCase()} condition. Inspected for reliable performance and packed securely for fast shipping.`;
  } else if (categoryBucket === 'tools') {
    hook = `${brandPrefix}${model || title} in ${condClean.toLowerCase()} condition. Inspected and ready for the jobsite or garage, packed safely with tracking.`;
  } else if (categoryBucket === 'vintage_glass') {
    hook = `${brandPrefix}${title} in ${condClean.toLowerCase()} condition. Carefully inspected vintage piece, double-padded for safe insured delivery.`;
  } else if (categoryBucket === 'apparel') {
    hook = `${brandPrefix}${title}${size ? ` (Size ${size})` : ''} in ${condClean.toLowerCase()} condition. Clean garment from a smoke-free home, shipped fast.`;
  } else {
    hook = `${brandPrefix}${title} in ${condClean.toLowerCase()} condition. Exact item pictured, inspected and packed carefully for prompt delivery.`;
  }

  return truncateAtWordBoundary(hook.replace(/\s+/g, ' ').trim(), 160);
}

/**
 * Resolves protective packaging method tailored to the item category.
 */
function resolvePackagingSummary(categoryBucket, item = {}) {
  const custom = (item.packagingMethod || item.packaging_method || '').trim();
  if (custom) return custom;
  if (categoryBucket === 'guitar') {
    return 'Double-boxed with corner protection, internal cushioning, and full neck support';
  }
  if (categoryBucket === 'apparel') {
    return 'Poly-bagged and packed inside a sturdy weather-resistant shipping box';
  }
  if (categoryBucket === 'vintage_glass') {
    return 'Individually bubble-wrapped and double-boxed with protective cushioning fill';
  }
  if (categoryBucket === 'sports') {
    const text = `${item.title || ''} ${item.item_name || ''} ${item.productType || ''}`.toLowerCase();
    if (/\b(baseball|puck)\b/.test(text)) {
      return 'UV-protected display cube inside a bubble-wrapped shipping box';
    }
    if (/\b(photo|8x10|11x14|16x20|card)\b/.test(text)) {
      return 'Rigid protective mailer with sleeve and corner protectors';
    }
    return 'Poly-bagged and packed inside a sturdy corrugated box with cushioning fill';
  }
  if (categoryBucket === 'music') {
    return 'Rigid mailer or padded corrugated carton with corner protection';
  }
  return 'Packed securely in a padded parcel with protective fill and tracking';
}

/**
 * Strips protected jersey brand / official / authentic jersey claims on custom stitched display jerseys.
 */
export function scrubCustomJerseyClaims(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text;
  out = out.replace(/\b(?:official|authentic)\s+(?:[A-Za-z0-9'.-]+\s+){0,3}?jersey\b/gi, 'custom stitched jersey');
  out = out.replace(/\b(?:Nike|Adidas|Mitchell\s*&\s*Ness|Reebok|Fanatics|Authentic|Official|NFL|MLB|NBA|NHL|NCAA)\b/gi, '');
  return out.replace(/ {2,}/g, ' ').replace(/ \./g, '.').replace(/ ,/g, ',').trim();
}

/**
 * Normalizes AI-generated middle HTML so it renders cleanly inside the single Block 2
 * Clean White Specifications Card without duplicating <span property="description">,
 * dark #111111 wrappers, or redundant Authentication sections.
 */
function normalizeAiMiddleForBlock2(rawAiHtml, { hasAuthenticationBlock = false, leadParagraphs = [] } = {}) {
  let html = sanitizeListingHtml(stripInternalTrackingNotes(String(rawAiHtml || '').trim()));
  if (!html) return '';

  // 1. Strip any duplicate <span property="description"> wrappers
  html = html.replace(/<span\b[^>]*property\s*=\s*(['"])description\1[^>]*>([\s\S]*?)<\/span>/gi, '$2');

  // 2. Strip any redundant Authentication card/section if Block 3 will render
  if (hasAuthenticationBlock) {
    html = html.replace(/<div\b[^>]*>\s*<h[23][^>]*>\s*Authentication[^<]*<\/h[23]>[\s\S]*?<\/div>/gi, '');
    html = html.replace(/<h[23][^>]*>\s*Authentication[^<]*<\/h[23]>(?:\s*<p\b[^>]*>[\s\S]*?<\/p>)?(?:\s*<ul\b[^>]*>[\s\S]*?<\/ul>)?/gi, '');
  }

  // 3. Strip dark wrapper <div style="...background-color: #111111..."> tags (keep non-styled semantic divs like class="ai-custom-card")
  html = html.replace(/<div\b[^>]*style\s*=\s*(['"])[^'"]*background-color\s*:[^'"]*\1[^>]*>/gi, '');
  // Balance stray closing </div> tags only if we stripped opening <div style="...background-color:..."> tags
  const openDivs = (html.match(/<div\b/gi) || []).length;
  let closeDivs = (html.match(/<\/div>/gi) || []).length;
  while (closeDivs > openDivs) {
    const lastIdx = html.lastIndexOf('</div>');
    if (lastIdx === -1) break;
    html = html.slice(0, lastIdx) + html.slice(lastIdx + 6);
    closeDivs--;
  }

  // 4. Normalize light-on-dark inline text colors to #111111 for the white card
  html = html.replace(/color\s*:\s*(?:#fff(?:fff)?|#e0e0e0|#f1c15b|rgb\(\s*241\s*,\s*193\s*,\s*91\s*\)|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/gi, 'color: #111111');

  // 5. Strip any leading or inner Item Details / Specifications headings (Block 2 renders the styled heading)
  html = html.replace(/<h[23]\b[^>]*>[\s\S]*?(?:Item\s+Details|Specifications)[\s\S]*?<\/h[23]>\s*/gi, '');

  // 6. Strip duplicate custom jersey / collector disclosures from Block 2 (disclosure belongs strictly in Block 4)
  html = html.replace(/<p\b[^>]*>\s*(?:<strong>)?\s*(?:(?:Collectible\s+)?Custom\s+Jersey\s+Disclosure|Collector\s+Disclosure):?[\s\S]*?<\/p>\s*/gi, '');
  html = html.replace(/<div\b[^>]*>\s*(?:<strong>)?\s*(?:(?:Collectible\s+)?Custom\s+Jersey\s+Disclosure|Collector\s+Disclosure):?[\s\S]*?<\/div>\s*/gi, '');
  html = html.replace(/<li\b[^>]*>\s*(?:<strong>)?\s*(?:(?:Collectible\s+)?Custom\s+Jersey\s+Disclosure|Collector\s+Disclosure):?[\s\S]*?<\/li>\s*/gi, '');

  // 7. Fix grammar and format-neutral phrasing in lead paragraphs
  html = html.replace(/\b(?:This|In\s+this)\s+auction\s+features\s+an?\s+custom\b/gi, 'This listing features a custom');
  html = html.replace(/\bThis\s+auction\s+features\s+an\b/gi, 'This listing features a');
  html = html.replace(/\bThis\s+auction\s+features\b/gi, 'This listing features');
  html = html.replace(/\bIn\s+this\s+auction\b/gi, 'In this listing');
  html = html.replace(/\bin\s+this\s+auction\b/gi, 'in this listing');
  html = html.replace(/\ban\s+custom\b/gi, 'a custom');
  html = html.replace(/\bthis\s+auction\b/gi, 'this listing');

  // 8. Strip any AI <p> that repeats Block 1 lead/overview paragraphs
  if (Array.isArray(leadParagraphs) && leadParagraphs.length > 0) {
    html = html.replace(/<p\b[^>]*>([\s\S]*?)<\/p>\s*/gi, (match, inner) => {
      if (isDuplicateParagraph(inner, leadParagraphs)) return '';
      return match;
    });
  }

  return `  <!-- Block 2: Clean White Specifications Card -->
  <div style="background-color: #ffffff; border: 1px solid #dddddd; color: #111111; padding: 18px; margin-bottom: 15px; border-radius: 6px;">
    <h3 style="color: #111111; margin: 0 0 10px 0; padding-bottom: 6px; border-bottom: 2px solid #b37a16;">Item Details &amp; Specifications</h3>
    ${html.trim()}
  </div>`;
}

/**
 * Wraps inner eBay listing cards with the official TechTrek Outpost header banner,
 * Schema.org Product microdata, ADD/END LISTING INFO delimiters, and compact dark footer.
 */
export const wrapEbayFullTemplate = (insertHtml, options = {}) => {
  const defaultBanner = 'https://i.ebayimg.com/images/g/fe4AAeSwSO1q8G1~/s-l1600.webp';
  const candidateBanner = typeof options.storeBannerUrl === 'string' ? options.storeBannerUrl.trim() : '';
  const storeBanner = candidateBanner && EBAY_EPS_IMG_SRC_RE.test(candidateBanner) ? candidateBanner : defaultBanner;
  const storeName = options.storeName || 'TechTrek Outpost';

  // Header Banner with dark/gold fallback bar if eBay prunes external banner image
  const headerBannerHtml = `  <!-- Header Banner -->
  <div style="width: 100%; margin-bottom: 18px; background-color: #111111; border: 1px solid #d6b56d; border-radius: 6px; padding: 8px 10px; box-sizing: border-box; text-align: center;">
    <img src="${escapeHtml(storeBanner)}" alt="" width="950" height="100" style="max-width: 100%; height: auto; display: block; margin: 0 auto; border-radius: 4px;">
    <div style="margin-top: 6px; font-size: 12px; color: #f1c15b; font-family: Arial, Helvetica, sans-serif; font-weight: bold; letter-spacing: 0.4px;">
      ${escapeHtml(storeName)} <span style="color: #e0e0e0; font-weight: normal;">| Verified Inventory &#8226; Exact Photos &#8226; Fast Tracked Shipping</span>
    </div>
  </div>`;

  // Mobile-first responsive footer strip (stacks cleanly below 375px; zero outbound links per eBay policy)
  const responsiveFooterHtml = `  <!-- Compact Dark Footer Strip -->
  <div style="width: 100%; background-color: #111111; border: 1px solid #333333; border-radius: 6px; padding: 14px 16px; margin-top: 20px; box-sizing: border-box; text-align: center;">
    <div style="color: #e0e0e0; font-size: 13px; font-family: Arial, Helvetica, sans-serif; line-height: 1.5; margin-bottom: 10px;">
      <strong style="color: #f1c15b;">${escapeHtml(storeName)}</strong> &nbsp;|&nbsp; Clear Item Details &nbsp;&#8226;&nbsp; Exact Photos &nbsp;&#8226;&nbsp; Carefully Packed
    </div>
    <div style="display: inline-block;">
      <span style="display: inline-block; padding: 8px 16px; background-color: #b37a16; color: #ffffff !important; text-decoration: none; font-size: 12px; font-weight: bold; border-radius: 4px; font-family: Arial, Helvetica, sans-serif;">
        Browse All Listings
      </span>
    </div>
  </div>`;

  return sanitizeEbayDescription(`<div typeof="Product" style="max-width: 900px; margin: 0 auto; font-family: Arial, Helvetica, sans-serif; background-color: #ffffff; color: #111111; box-sizing: border-box; line-height: 1.5;">

${headerBannerHtml}

  <!-- Content Container -->
  <div style="font-size: 15px; background-color: #ffffff; color: #111111; margin-bottom: 20px; box-sizing: border-box;">

<!-- =======================================================
       ADD LISTING INFO HERE
====================================================== -->

${insertHtml}

<!-- =======================================================
       END LISTING INFO HERE
======================================================= -->

  </div>

${responsiveFooterHtml}

</div>`.trim());
};

export const generateEbayListingHtml = (item = {}) => {
  // Parse Outpost attributes if stored as JSON string
  let parsedAttrs = {};
  if (typeof item.attributes === 'string') {
    try {
      parsedAttrs = JSON.parse(item.attributes);
    } catch {
      parsedAttrs = {};
    }
  } else if (item.attributes && typeof item.attributes === 'object') {
    parsedAttrs = item.attributes;
  }

  // Dynamic mapping with Outpost inventory schema fallbacks
  const title = (item.title || item.item_name || parsedAttrs.title || 'Authentic Collectible').trim();
  const rawDescription = (item.description || item.notes || item.additional_description || parsedAttrs.description || '').trim();
  const description = stripInternalTrackingNotes(rawDescription);

  const defaultPristineNote = resolveDefaultConditionNotes(item);
  const condition = (item.item_condition || item.condition || parsedAttrs.condition || resolveDefaultItemCondition(item) || '').trim();
  const conditionHeader = (item.conditionHeader || parsedAttrs.condition_header || '').trim();
  const conditionSubheader = (item.conditionSubheader || item.condition_notes || parsedAttrs.condition_subheader || defaultPristineNote || '').trim();
  const isAuthUsedCond = isAuthenticUsedMemorabilia({ ...item, item_condition: condition });
  const isAutographedSignal = Boolean(
    (item.authentication && typeof item.authentication === 'object') ||
    item.athlete || item.athlete_person || item.signer || parsedAttrs.athlete_person ||
    (item.authenticator || parsedAttrs.authenticator) ||
    item.inscription || parsedAttrs.inscription ||
    /\b(signed|autograph|autographed)\b/i.test(title)
  );
  const rawConditionDetails = (
    item.conditionDetails ||
    item.condition_details ||
    item.condition_notes ||
    (conditionHeader && conditionSubheader ? `${conditionHeader}: ${conditionSubheader}` : '') ||
    (isAuthUsedCond
      ? 'Authentic Used / Game-Used. Genuine used or played collectible exhibiting authentic wear; please review all photos carefully for exact condition and autograph details.'
      : (defaultPristineNote || (isAutographedSignal && /^like new$/i.test(condition)
          ? 'Like New. Hand-signed collectible in clean display condition; please review all photos carefully for exact signature placement and item details.'
          : (condition ? `${condition}. Please review all photos carefully for the exact condition, quality, and details.` : '')))) ||
    parsedAttrs.conditionDetails ||
    'Please review all photos carefully for the exact condition, quality, and details.'
  ).trim();
  const conditionDetails = stripInternalTrackingNotes(rawConditionDetails) || 'Please review all photos carefully for the exact condition, quality, and details.';

  const brand = cleanBrandValue(item.brand || parsedAttrs.brand || '');
  const model = (item.model || parsedAttrs.model || '').trim();
  const productType = (item.productType || item.product_type || parsedAttrs.product_type || '').trim();
  const category = (item.category || parsedAttrs.category || '').trim();
  const sportOrGenre = (item.sportOrGenre || item.sport_genre || parsedAttrs.sport_genre || '').trim();
  const athlete = (item.athlete || item.athlete_person || item.signer || parsedAttrs.athlete_person || '').trim();
  const teamOrBand = (item.teamOrBand || item.team_or_band || item.team || parsedAttrs.team_or_band || '').trim();
  const inscription = (item.inscription || parsedAttrs.inscription || '').trim();
  const size = (item.size || item.wearableSize || item.dimensions || parsedAttrs.size || parsedAttrs.dimensions || '').trim();
  const material = (item.material || item.finish || item.instrument_finish || item.photo_finish || parsedAttrs.material || parsedAttrs.finish || parsedAttrs.instrument_finish || parsedAttrs.photo_finish || '').trim();
  const itemSubtype = (item.item_subtype || parsedAttrs.item_subtype || '').trim();
  const color = (item.color || parsedAttrs.color || '').trim();
  const framingStatus = (item.framing_status || parsedAttrs.framing_status || '').trim();
  const frameDimensions = (item.frame_dimensions || parsedAttrs.frame_dimensions || '').trim();
  const inkColor = (item.ink_color || parsedAttrs.ink_color || '').trim();
  const signatureLocation = (item.signature_location || item.signed_surface || parsedAttrs.signature_location || parsedAttrs.signed_surface || '').trim();
  const colorway = (item.colorway || parsedAttrs.colorway || '').trim();
  const equipmentModel = (item.equipment_model || parsedAttrs.equipment_model || '').trim();
  const albumTitle = (item.album_title || parsedAttrs.album_title || '').trim();
  const mediaFormat = (item.media_format || parsedAttrs.media_format || '').trim();
  const cardYear = (item.card_year || parsedAttrs.card_year || '').trim();
  const cardSet = (item.card_set || parsedAttrs.card_set || '').trim();
  const cardNumber = (item.card_number || parsedAttrs.card_number || '').trim();
  const parallelSerial = (item.parallel_serial || parsedAttrs.parallel_serial || '').trim();
  const cardGrade = (item.card_grade || parsedAttrs.card_grade || '').trim();
  const autoGrade = (item.auto_grade || parsedAttrs.auto_grade || '').trim();

  const combinedText = `${title} ${productType} ${category} ${description}`.toLowerCase();
  const isCustomJersey = Boolean(
    item.isCustomJersey ?? item.is_custom_jersey ?? parsedAttrs.is_custom_jersey ??
    (/\bcustom\b/.test(combinedText) && /\bjersey\b/.test(combinedText))
  );
  const isPickguardSignedGuitar = Boolean(
    item.isPickguardSignedGuitar ?? item.is_pickguard_guitar ?? parsedAttrs.is_pickguard_guitar ??
    (/\bpickguard\b/.test(combinedText) && /\bguitar\b/.test(combinedText))
  );
  const isWearable = Boolean(
    item.isWearable ?? item.is_wearable ?? parsedAttrs.is_wearable ??
    /\b(jersey|shirt|t-shirt|tee|hoodie|jacket|sweatshirt|pullover|apparel|vest)\b/i.test(combinedText)
  );

  // Handle features (array, string, or parsed attributes)
  let rawFeatures = item.features || parsedAttrs.features || [];
  if (typeof rawFeatures === 'string') {
    rawFeatures = rawFeatures.split('\n').map(f => f.trim().replace(/^[-•*]\s*/, '')).filter(Boolean);
  }
  const features = Array.isArray(rawFeatures) ? rawFeatures.map(f => stripInternalTrackingNotes(String(f || ''))).filter(Boolean) : [];

  // Handle specs (array of {label, value}, object, or string)
  let parsedSpecs = [];
  const rawSpecs = item.specs || parsedAttrs.specs;
  if (Array.isArray(rawSpecs)) {
    parsedSpecs = rawSpecs.filter(s => s && s.label && s.value).map(s => ({ label: String(s.label).trim(), value: String(s.value).trim() }));
  } else if (rawSpecs && typeof rawSpecs === 'object') {
    parsedSpecs = Object.entries(rawSpecs).filter(([, v]) => v != null && String(v).trim() !== '').map(([label, value]) => ({ label: label.trim(), value: String(value).trim() }));
  } else if (typeof rawSpecs === 'string' && rawSpecs.trim()) {
    parsedSpecs = rawSpecs.split('\n').map(line => {
      const idx = line.indexOf(':');
      if (idx === -1) return null;
      const label = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      return (label && value) ? { label, value } : null;
    }).filter(Boolean);
  }

  // Intelligently resolve authentication (AI-008: evidence-typed, hologram-only never COA)
  let authentication = null;
  const rawAuth = (item.authenticator || parsedAttrs.authenticator || '').trim();
  const certNum = (item.certNumber || item.cert_number || parsedAttrs.cert_number || '').trim();
  const certIsPlaceholder = !certNum || /^(?:n\/?a|tbd|pending|unknown|none|placeholder|x{3,}|\[.*cert.*\]|-+)$/i.test(certNum.replace(/^#/, ''));
  const resolvedAuthType = (item.authType || item.auth_type || parsedAttrs.auth_type || '').trim();
  const isHoloOnly = Boolean(
    resolvedAuthType &&
    !/\b(?:coa|loa|certificate\s+of\s+authenticity|letter\s+of\s+authenticity|full\s+loa|basic\s+cert)\b/i.test(resolvedAuthType) &&
    /\b(?:hologram(?:\s+only)?|sticker(?:\s+only)?|holo|team\s*\/?\s*league\s*holo)\b/i.test(resolvedAuthType)
  );
  const hasExplicitCoaTier = Boolean(
    resolvedAuthType &&
    /\b(?:coa|loa|certificate\s+of\s+authenticity|letter\s+of\s+authenticity|basic\s+cert)\b/i.test(resolvedAuthType)
  );
  const isCertified = Boolean(rawAuth && !['Raw', 'Uncertified', 'None', 'Other', 'N/A', ''].includes(rawAuth));
  const isAutographed = Boolean(
    (item.authentication && typeof item.authentication === 'object') ||
    athlete ||
    isCertified ||
    inscription ||
    /\b(signed|autograph|autographed)\b/i.test(title)
  );
  const hasVerifiedCert = Boolean(isCertified && !certIsPlaceholder);
  const storePolicies = (item.storePolicies && typeof item.storePolicies === 'object') ? item.storePolicies : {};
  const smokeFreeVerified = Boolean(
    storePolicies.smokeFreeVerified === true ||
    item.smoke_free_verified === true ||
    parsedAttrs.smoke_free_verified === true
  );
  const climateControlledVerified = Boolean(
    storePolicies.climateControlledVerified === true ||
    item.climate_controlled_verified === true ||
    parsedAttrs.climate_controlled_verified === true
  );

  if (item.authentication && typeof item.authentication === 'object') {
    authentication = item.authentication;
  } else {
    const authType = (resolvedAuthType || (athlete ? `Witnessed / Autograph (${athlete})` : 'Professional Certification')).trim();
    if (isCertified || (isAutographed && !certIsPlaceholder)) {
      authentication = {
        provider: rawAuth || 'Certified Authentication',
        certNumber: certIsPlaceholder ? 'N/A' : certNum,
        type: authType || 'Witnessed',
        isHologramOnly: isHoloOnly,
        hasVerifiedCert,
        hasExplicitCoaTier,
        verificationUrl: item.certUrl || item.cert_url || parsedAttrs.cert_url || null
      };
    }
  }

  // Handle included items (array, string, or parsed attributes)
  let rawIncluded = item.includedItems || item.included_items || item.includedInSale || parsedAttrs.included_items || parsedAttrs.included_in_sale || [];
  if (typeof rawIncluded === 'string') {
    rawIncluded = rawIncluded.split('\n').map(i => i.trim().replace(/^[-•*]\s*/, '')).filter(Boolean);
  }
  const includedItems = Array.isArray(rawIncluded) ? rawIncluded.map(i => stripInternalTrackingNotes(String(i || ''))).filter(Boolean) : [];

  const categoryBucket = detectEbayTemplateCategory(item, parsedAttrs);
  const isMusic = categoryBucket === 'music' || categoryBucket === 'guitar';

  const safeHeaderBrand = (isCustomJersey || isPickguardSignedGuitar) ? '' : brand;
  // Dynamic header subtitle bar
  const subtitleParts = isAutographed
    ? [
        authentication ? `${authentication.provider} Authenticated` : 'Hand-Signed Collectible',
        authentication?.certNumber && authentication.certNumber !== 'N/A' ? `Cert #${authentication.certNumber}` : '',
        inscription ? `Inscription: "${inscription}"` : ''
      ].filter(Boolean)
    : [
        safeHeaderBrand ? `Brand: ${safeHeaderBrand}` : '',
        model ? `Model: ${model}` : (productType || (category && category !== 'General' ? category : '')),
        condition ? `Condition: ${condition}` : ''
      ].filter(Boolean);
  const headerSubtitle = subtitleParts.length > 0
    ? subtitleParts.join(' | ')
    : 'TechTrek Outpost | Inspected & Ready to Ship';

  // Block 1: concise SEO hook inside <span property="description"> + optional full body below (never repeating)
  const customSeoHook = (item.seoSummary || item.seo_summary || '').trim();
  const autoSeoHook = buildCategorySeoHook({
    title,
    brand: isCustomJersey ? '' : brand,
    model,
    athlete,
    teamOrBand,
    size: isWearable ? size : '',
    condition: condition || 'Excellent',
    isAutographed,
    isCustomJersey,
    isPickguardSignedGuitar,
    authentication,
    categoryBucket
  });
  let schemaDescription = '';
  let overflowDescription = '';
  if (customSeoHook) {
    schemaDescription = truncateAtWordBoundary(customSeoHook, 780);
    if (description && !isDuplicateParagraph(description, [schemaDescription])) {
      overflowDescription = description;
    }
  } else if (description && description.length > 780) {
    schemaDescription = autoSeoHook;
    overflowDescription = isDuplicateParagraph(description, [schemaDescription]) ? '' : description;
  } else {
    schemaDescription = description || autoSeoHook;
    overflowDescription = '';
  }
  if (isCustomJersey) {
    schemaDescription = scrubCustomJerseyClaims(schemaDescription);
    if (overflowDescription) overflowDescription = scrubCustomJerseyClaims(overflowDescription);
  }

  // Block 2: Dynamic non-empty Specifications list (Clean White Card)
  const specRows = [];
  const addSpec = (label, value) => {
    let cleanVal = stripInternalTrackingNotes(String(value || '')).trim();
    if (isCustomJersey) cleanVal = scrubCustomJerseyClaims(cleanVal);
    if (!cleanVal || cleanVal.toLowerCase() === 'n/a') return;
    if (String(label || '').trim().toLowerCase() === 'brand' && !cleanBrandValue(cleanVal)) return;
    if (!specRows.some(r => r.label.toLowerCase() === label.toLowerCase())) {
      specRows.push({ label, value: cleanVal });
    }
  };

  if (athlete) addSpec(isMusic ? 'Artist / Signer' : 'Signer / Subject', athlete);
  if (teamOrBand) addSpec(isMusic ? 'Band / Act' : 'Team / Franchise', teamOrBand);
  if (sportOrGenre) addSpec(isMusic ? 'Genre' : 'Sport / Category', sportOrGenre);
  if (!isCustomJersey && !isPickguardSignedGuitar && brand) {
    addSpec('Brand', brand);
  }
  if (model) addSpec('Model', model);
  if (productType || (category && category !== 'General')) {
    addSpec('Item Type', itemSubtype ? `${productType || category} (${itemSubtype})` : (productType || category));
  }
  if (equipmentModel) addSpec('Equipment Model', equipmentModel);
  if (albumTitle) addSpec('Album / Release', mediaFormat ? `${albumTitle} (${mediaFormat})` : albumTitle);
  if (cardYear || cardSet) addSpec('Card Set', [cardYear, cardSet, cardNumber, parallelSerial].filter(Boolean).join(' '));
  if (cardGrade) addSpec('Grade', autoGrade ? `${cardGrade} / ${autoGrade}` : cardGrade);
  if (size && (isWearable || !isAutographed || categoryBucket === 'sports' || /\b(photo|poster)\b/i.test(`${category} ${productType}`))) {
    addSpec(isWearable ? 'Size' : 'Size / Dimensions', size);
  }
  if (color) addSpec('Color', color);
  if (colorway && colorway.toLowerCase() !== color.toLowerCase()) addSpec('Colorway', colorway);
  if (material) addSpec('Material / Finish', material);
  if (inkColor) addSpec('Ink Color', inkColor);
  if (signatureLocation) addSpec('Signature Placement', signatureLocation);
  if (framingStatus && framingStatus !== 'Unframed') {
    addSpec('Display / Framing', frameDimensions ? `${framingStatus} (${frameDimensions})` : framingStatus);
  }
  if (inscription) addSpec('Inscription', `"${inscription}"`);
  addSpec('Condition', condition || 'Pre-Owned / See Photos');
  for (const s of parsedSpecs) {
    addSpec(s.label, s.value);
  }

  const specBulletsHtml = specRows
    .map(r => `<li><strong>${escapeHtml(r.label)}:</strong> ${escapeHtml(r.value)}</li>`)
    .join('\n      ');

  // Block 3: Conditional Dark Authentication Card OR Key Features Card (AI-008 evidence-typed)
  let block3Html = '';
  if (authentication) {
    const hasValidCertNum = Boolean(authentication.certNumber && authentication.certNumber !== 'N/A' && !/^(?:tbd|pending|unknown|none|placeholder|x{3,})$/i.test(String(authentication.certNumber).trim()));
    const holoOnly = Boolean(authentication.isHologramOnly);
    const introText = holoOnly
      ? `This item carries a ${escapeHtml(authentication.provider)} tamper-evident hologram sticker.`
      : (hasValidCertNum
        ? 'This item has been professionally authenticated.'
        : `Authentication provider listed: ${escapeHtml(authentication.provider)}.`);
    const safeVerificationLine = hasValidCertNum
      ? `Verify serial number ${escapeHtml(authentication.certNumber)} directly in the ${escapeHtml(authentication.provider)} online certification database.`
      : '';
    block3Html = `
  <!-- Block 3: Authentication Card -->
  <div style="background-color: #111111; border: 1px solid #333333; color: #e0e0e0; padding: 18px; margin-bottom: 15px; border-radius: 6px;">
    <h3 style="color: #f1c15b; margin-top: 0;">Authentication</h3>
    <p style="color: #e0e0e0; margin-bottom: 10px;">${introText}</p>
    <ul style="margin: 0; padding-left: 20px; color: #e0e0e0;">
      <li>Authenticator: ${escapeHtml(authentication.provider)}</li>
      ${hasValidCertNum ? `<li>Certification Number: ${escapeHtml(authentication.certNumber)}</li>` : ''}
      <li>Details: ${escapeHtml(authentication.type)}</li>
      ${safeVerificationLine ? `<li>Verification: ${safeVerificationLine}</li>` : ''}
    </ul>
  </div>`;
  } else if (features.length > 0) {
    block3Html = `
  <!-- Block 3: Key Features Card -->
  <div style="background-color: #111111; border: 1px solid #333333; color: #e0e0e0; padding: 18px; margin-bottom: 15px; border-radius: 6px;">
    <h3 style="color: #f1c15b; margin-top: 0;">Key Features</h3>
    <ul style="margin: 0; padding-left: 20px; color: #e0e0e0;">
      ${features.map(f => `<li>${escapeHtml(f)}</li>`).join('\n      ')}
    </ul>
  </div>`;
  }

  const cleanConditionSummary = isCustomJersey ? scrubCustomJerseyClaims(conditionDetails) : conditionDetails;
  const conditionDuplicatesLead = isDuplicateParagraph(cleanConditionSummary, [schemaDescription, overflowDescription]);
  const conditionCalloutHtml = (cleanConditionSummary && !conditionDuplicatesLead)
    ? `<div style="background-color: #f8f5ee; border-left: 4px solid #b37a16; color: #111111; padding: 10px 12px; margin: 0 0 12px 0; border-radius: 4px; font-size: 13px; line-height: 1.5;">
      <strong style="color: #111111;">Condition Highlights (${escapeHtml(condition || 'Inspected')}):</strong> ${escapeHtml(cleanConditionSummary)}
    </div>`
    : '';

  // Resolve middle section: AI-generated content normalized into Block 2 Clean White Card, or deterministic Block 2 + Block 3
  const hasAiMiddle = typeof item.aiGeneratedMiddleSection === 'string' && item.aiGeneratedMiddleSection.trim().length > 0;
  let middleSectionHtml = '';
  if (hasAiMiddle) {
    let normalizedAi = normalizeAiMiddleForBlock2(item.aiGeneratedMiddleSection, {
      hasAuthenticationBlock: Boolean(authentication),
      leadParagraphs: [schemaDescription, overflowDescription].filter(Boolean)
    });
    if (isCustomJersey) normalizedAi = scrubCustomJerseyClaims(normalizedAi);
    middleSectionHtml = normalizedAi + block3Html;
  } else {
    middleSectionHtml = `  <!-- Block 2: Clean White Specifications Card -->
  <div style="background-color: #ffffff; border: 1px solid #dddddd; color: #111111; padding: 18px; margin-bottom: 15px; border-radius: 6px;">
    <h3 style="color: #111111; margin: 0 0 10px 0; padding-bottom: 6px; border-bottom: 2px solid #b37a16;">Item Details &amp; Specifications</h3>
    ${conditionCalloutHtml}
    <ul style="margin: 0; padding-left: 20px; color: #111111; line-height: 1.7;">
      ${specBulletsHtml}
    </ul>
  </div>${block3Html}`;
  }

  // Block 4: What's Included & Collector/Buyer Notes (AI-008 evidence-typed)
  const buildAuthIncludedBullet = () => {
    if (!authentication) return '';
    const hasRealCert = Boolean(authentication.certNumber && authentication.certNumber !== 'N/A' && !/^(?:tbd|pending|unknown|none|placeholder|x{3,})$/i.test(String(authentication.certNumber).trim()));
    if (!hasRealCert && !authentication.hasExplicitCoaTier) return '';
    const label = authentication.isHologramOnly
      ? `${escapeHtml(authentication.provider)} Tamper-Proof Hologram`
      : (authentication.hasExplicitCoaTier
        ? `${escapeHtml(authentication.provider)} COA / Tamper-Proof Hologram`
        : `${escapeHtml(authentication.provider)} Authentication`);
    return `<li>${label}${hasRealCert ? ` (#${escapeHtml(authentication.certNumber)})` : ''}</li>`;
  };
  const includedBullets = includedItems.length > 0
    ? includedItems.map(i => `<li>${escapeHtml(i)}</li>`)
    : [
        `<li>${escapeHtml(title)}</li>`,
        buildAuthIncludedBullet()
      ].filter(Boolean);
  const hasExplicitPropIncluded = includedItems.some(i => /\b(stand|easel|display\s*case|acrylic\s*case|jewel\s*case|frame|hanging\s*hardware)\b/i.test(String(i || '')));
  if (!hasExplicitPropIncluded && !(framingStatus && framingStatus !== 'Unframed')) {
    includedBullets.push('<li>Display props, stands, or frames shown in photos are not included unless explicitly listed under What Is Included.</li>');
  }

  const storageNoteHtml = smokeFreeVerified && climateControlledVerified
    ? '<li>Smoke-Free Collection: Stored in a clean, smoke-free, climate-controlled collection.</li>'
    : (smokeFreeVerified
      ? '<li>Smoke-Free Collection: Stored in a clean, smoke-free environment.</li>'
      : (climateControlledVerified
        ? '<li>Storage: Stored in a climate-controlled environment.</li>'
        : '<li>Storage: Stored carefully prior to shipping.</li>'));

  const packagingMethod = resolvePackagingSummary(categoryBucket, { ...item, title });
  let conditionalDisclosure = '';
  if (isCustomJersey) {
    conditionalDisclosure = '<li>Collector Disclosure: Custom stitched display jersey with sewn tackle-twill name and numbers; not affiliated with or manufactured by any pro sports league or apparel brand.</li>';
  } else if (isPickguardSignedGuitar) {
    conditionalDisclosure = '<li>Collector Disclosure: Autograph is on the custom insert pickguard mounted to a brand-new, non-stage-played 38-inch display acoustic guitar intended for wall or case display.</li>';
  } else {
    conditionalDisclosure = '<li>Buyer Note: Exact item pictured. Please review all photos carefully for full details.</li>';
  }

  const block4Heading = isAutographed
    ? "What's Included &amp; Collector Notes"
    : "What's Included &amp; Buyer Notes";

  return sanitizeListingHtml(`
<div style="font-family: Arial, Helvetica, sans-serif; background-color: #ffffff; color: #111111; max-width: 900px; margin: 0 auto; line-height: 1.5;">

  <!-- Dark Gold Title Header Card -->
  <div style="background-color: #111111; border: 1px solid #d6b56d; color: #e0e0e0; padding: 18px; margin-bottom: 15px; border-radius: 6px; text-align: center;">
    <h2 style="color: #f1c15b; margin: 0 0 6px 0; font-size: 20px; line-height: 1.3;">${escapeHtml(title)}</h2>
    <p style="margin: 0; color: #e0e0e0; font-size: 13px;">${escapeHtml(headerSubtitle)}</p>
  </div>

  <!-- Block 1: Light Gold Tint Summary Card -->
  <div style="background-color: #faf6ee; border: 1px solid #e2c992; color: #111111; padding: 18px; margin-bottom: 15px; border-radius: 6px;">
    <p style="margin: 0; color: #111111; font-size: 15px; line-height: 1.6;"><span property="description">${escapeHtml(schemaDescription)}</span></p>
    ${overflowDescription ? `<p style="margin: 10px 0 0 0; color: #111111; font-size: 14px;">${escapeHtml(overflowDescription)}</p>` : ''}
  </div>

${middleSectionHtml}

  <!-- Block 4: Dark What's Included & Notes Card -->
  <div style="background-color: #111111; border: 1px solid #333333; color: #e0e0e0; padding: 18px; border-radius: 6px;">
    <h3 style="color: #f1c15b; margin-top: 0;">${block4Heading}</h3>
    <ul style="margin: 0; padding-left: 20px; color: #e0e0e0; line-height: 1.7;">
      ${includedBullets.join('\n      ')}
      ${storageNoteHtml}
      <li>Packaging &amp; Shipping: ${escapeHtml(packagingMethod)}</li>
      ${conditionalDisclosure}
    </ul>
  </div>

</div>
  `);
};
