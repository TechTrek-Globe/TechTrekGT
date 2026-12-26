/**
 * Canonical eBay field character-limit registry and deterministic clamping helpers.
 * Shared pure ESM source of truth imported by both Cloudflare Worker APIs/prompts
 * and React frontend components. Zero em dashes.
 */

export const EBAY_FIELD_LIMITS = Object.freeze({
  title: 80,
  subtitle: 55,
  sku: 50,
  conditionDescription: 1000,
  aspectName: 40,
  aspectValue: 65,
  inventoryDescription: 4000,
  offerListingDescription: 500000
});

const FIELD_LIMIT_ALIASES = Object.freeze({
  title: 'title',
  ebay_title: 'title',
  channel_title: 'title',
  relist_title: 'title',
  subtitle: 'subtitle',
  ebay_subtitle: 'subtitle',
  sku: 'sku',
  ebay_inventory_sku: 'sku',
  conditionDescription: 'conditionDescription',
  condition_description: 'conditionDescription',
  ebay_condition_description: 'conditionDescription',
  condition_subheader: 'conditionDescription',
  condition_notes: 'conditionDescription',
  aspectName: 'aspectName',
  aspect_name: 'aspectName',
  aspectValue: 'aspectValue',
  aspect_value: 'aspectValue',
  inventoryDescription: 'inventoryDescription',
  inventory_description: 'inventoryDescription',
  product_description: 'inventoryDescription',
  offerListingDescription: 'offerListingDescription',
  offer_listing_description: 'offerListingDescription',
  listingDescription: 'offerListingDescription',
  listing_description: 'offerListingDescription',
  description_html: 'offerListingDescription',
  insert_html: 'offerListingDescription',
  ebay_description: 'offerListingDescription'
});

/**
 * Resolves the canonical character limit for a field name or alias, or null if unknown.
 *
 * @param {string} fieldKey
 * @returns {number|null}
 */
export function getEbayFieldLimit(fieldKey) {
  const key = String(fieldKey || '').trim();
  const canonical = FIELD_LIMIT_ALIASES[key];
  if (!canonical) return null;
  return EBAY_FIELD_LIMITS[canonical] ?? null;
}

/**
 * Truncates text cleanly on a word boundary to fit within maxChars UTF-16 code units.
 * Single-line inputs collapse excess horizontal whitespace.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
export function truncateAtWordBoundary(text, maxChars) {
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  const raw = String(text == null ? '' : text);
  const isSingleLine = !raw.includes('\n') && !raw.includes('\r');
  const clean = isSingleLine ? raw.replace(/\s+/g, ' ').trim() : raw.trim();
  if (clean.length <= limit) return clean;
  const slice = clean.slice(0, limit);
  const lastSpace = slice.search(/\s\S*$/);
  if (lastSpace >= Math.floor(limit * 0.45)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

/**
 * Deterministically clamps a single eBay field value to its canonical character limit.
 *
 * @param {string} fieldKey
 * @param {*} value
 * @returns {{ value: string, clamped: boolean, original_length: number, clamped_length: number, limit: number|null }}
 */
export function clampEbayFieldValue(fieldKey, value) {
  const raw = value == null ? '' : String(value);
  const trimmed = raw.trim();
  const limit = getEbayFieldLimit(fieldKey);
  if (limit === null) {
    return {
      value: trimmed,
      clamped: false,
      original_length: trimmed.length,
      clamped_length: trimmed.length,
      limit: null
    };
  }
  if (trimmed.length <= limit) {
    return {
      value: trimmed,
      clamped: false,
      original_length: trimmed.length,
      clamped_length: trimmed.length,
      limit
    };
  }
  const canonical = FIELD_LIMIT_ALIASES[String(fieldKey || '').trim()];
  const isHtmlField = canonical === 'offerListingDescription' || canonical === 'inventoryDescription';
  const clampedValue = isHtmlField
    ? trimmed.slice(0, limit)
    : truncateAtWordBoundary(trimmed, limit);
  return {
    value: clampedValue,
    clamped: clampedValue.length !== trimmed.length || clampedValue !== trimmed,
    original_length: trimmed.length,
    clamped_length: clampedValue.length,
    limit
  };
}

/**
 * Clamps an eBay aspects / item_specifics map so every aspect name is <= 40 chars
 * and every value (string or string[]) is <= 65 chars per value.
 *
 * @param {Record<string, string|string[]>} aspects
 * @param {object} [options]
 * @param {boolean} [options.arrayValues=true] - When false, preserves scalar strings when input was scalar.
 * @returns {{ aspects: Record<string, string|string[]>, clamped_fields: Array<{ field: string, original_length: number, clamped_length: number, limit: number }> }}
 */
export function clampEbayAspects(aspects, { arrayValues = true } = {}) {
  const result = {};
  const clampedFields = [];
  if (!aspects || typeof aspects !== 'object' || Array.isArray(aspects)) {
    return { aspects: result, clamped_fields: clampedFields };
  }

  for (const [rawName, rawVal] of Object.entries(aspects)) {
    const cleanNameRaw = String(rawName == null ? '' : rawName).trim();
    if (!cleanNameRaw) continue;
    const nameClamp = clampEbayFieldValue('aspectName', cleanNameRaw);
    const name = nameClamp.value;
    if (!name) continue;
    if (nameClamp.clamped) {
      clampedFields.push({
        field: `aspect_name:${name}`,
        original_length: nameClamp.original_length,
        clamped_length: nameClamp.clamped_length,
        limit: nameClamp.limit
      });
    }

    const wasArray = Array.isArray(rawVal);
    const list = wasArray ? rawVal : [rawVal];
    const nextValues = [];
    const seen = new Set();

    for (const entry of list) {
      if (entry == null) continue;
      const str = String(entry).trim();
      if (!str) continue;
      const valClamp = clampEbayFieldValue('aspectValue', str);
      if (valClamp.clamped) {
        clampedFields.push({
          field: `aspect:${name}`,
          original_length: valClamp.original_length,
          clamped_length: valClamp.clamped_length,
          limit: valClamp.limit
        });
      }
      if (!valClamp.value) continue;
      const dedupeKey = valClamp.value.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      nextValues.push(valClamp.value);
    }

    if (nextValues.length === 0) continue;
    if (arrayValues || wasArray || nextValues.length > 1) {
      result[name] = nextValues;
    } else {
      result[name] = nextValues[0];
    }
  }

  return { aspects: result, clamped_fields: clampedFields };
}

/**
 * Builds a concise prompt constraint block citing every canonical eBay field limit.
 *
 * @returns {string}
 */
export function buildEbayFieldLimitsPromptBlock() {
  return [
    'eBay Character Limits (STRICT - never exceed):',
    `- Title: ${EBAY_FIELD_LIMITS.title} characters max`,
    `- Subtitle (if used): ${EBAY_FIELD_LIMITS.subtitle} characters max`,
    `- SKU: ${EBAY_FIELD_LIMITS.sku} characters max`,
    `- Condition Description: ${EBAY_FIELD_LIMITS.conditionDescription.toLocaleString('en-US')} characters max`,
    `- Item Specifics Aspect Name: ${EBAY_FIELD_LIMITS.aspectName} characters max`,
    `- Item Specifics Aspect Value: ${EBAY_FIELD_LIMITS.aspectValue} characters max per value`,
    `- InventoryItem product.description: ${EBAY_FIELD_LIMITS.inventoryDescription.toLocaleString('en-US')} characters max`,
    `- Offer listingDescription (sanitized HTML): ${EBAY_FIELD_LIMITS.offerListingDescription.toLocaleString('en-US')} characters max`,
    '- Policy safety: zero off-eBay URLs, zero <a href> links, zero schema.org URLs, zero em dashes or en dashes.'
  ].join('\n');
}
