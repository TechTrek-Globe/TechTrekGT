/**
 * Shared pure-ESM AI scope contract, server-side field enforcement,
 * before/after diff builder, and pure workspace apply helpers.
 *
 * Imported by both:
 * - functions/api/ai/generate-ebay-details.js (server-side enforcement)
 * - src/components/ListingCopyModal.jsx & src/components/listing/WorkspaceAiPanel.jsx
 *
 * Zero D1 migrations, zero new routes. No em dashes anywhere.
 */
import {
  SUPPORTED_PLATFORMS,
  getPlatformRules,
  computeUtf16Length,
  sanitizeNoEmDash,
  detectItemVariantFlags,
  normalizeListingTitleTokens
} from './platformListingRules.js';
import {
  stripInternalTrackingNotes,
  sanitizeListingHtml,
  scrubCustomJerseyClaims
} from './ebayTemplate.js';
import {
  EBAY_FIELD_LIMITS,
  clampEbayFieldValue,
  clampEbayAspects
} from './ebayFieldLimits.js';

export const AI_SCOPE_IDS = Object.freeze({
  DESCRIPTION_ONLY: 'description_only',
  LISTING_COPY: 'listing_copy',
  TITLE_SUGGESTIONS: 'title_suggestions',
  FULL_OPTIMIZE: 'full_optimize'
});

export const AI_SCOPE_ORDER = Object.freeze([
  AI_SCOPE_IDS.DESCRIPTION_ONLY,
  AI_SCOPE_IDS.LISTING_COPY,
  AI_SCOPE_IDS.TITLE_SUGGESTIONS,
  AI_SCOPE_IDS.FULL_OPTIMIZE
]);

export const AI_FIELD_LABELS = Object.freeze({
  condition_subheader: 'Condition Subheader',
  features: 'Key Bullet Features',
  description: 'Detailed Description',
  specs: 'Item Specifications',
  compatibility: 'Vehicle / Fitment Compatibility',
  channel_titles: 'Channel Title Suggestions',
  channel_title: 'Channel Title',
  relist_title: '14-Day Relist Title',
  description_html: 'Description HTML',
  insert_html: 'Inner Description HTML',
  description_plain_text: 'Plain-Text Description',
  hashtags: 'Hashtags',
  product_tags: 'Product Tags',
  platform_payload: 'Channel Payload'
});

export const AI_SCOPES = Object.freeze({
  [AI_SCOPE_IDS.DESCRIPTION_ONLY]: Object.freeze({
    id: AI_SCOPE_IDS.DESCRIPTION_ONLY,
    label: 'Description only',
    shortLabel: 'Description',
    description: 'Regenerates buyer-facing description components only (condition subheader, key bullet features, and detailed description body).',
    untouchedSummary: 'Title, item specifics/aspects, category, condition, price, quantity, shipping, photos, fitment, and specs stay untouched.',
    allowedFields: Object.freeze(['condition_subheader', 'features', 'description']),
    previewMode: 'diff'
  }),
  [AI_SCOPE_IDS.LISTING_COPY]: Object.freeze({
    id: AI_SCOPE_IDS.LISTING_COPY,
    label: 'Listing copy',
    shortLabel: 'Listing Copy',
    description: 'Regenerates buyer-facing description components plus item specifications and vehicle/fitment compatibility lines.',
    untouchedSummary: 'Title, item specifics/aspects, category, condition, price, quantity, shipping, and photos stay untouched.',
    allowedFields: Object.freeze(['condition_subheader', 'features', 'description', 'specs', 'compatibility']),
    previewMode: 'diff'
  }),
  [AI_SCOPE_IDS.TITLE_SUGGESTIONS]: Object.freeze({
    id: AI_SCOPE_IDS.TITLE_SUGGESTIONS,
    label: 'Title suggestions',
    shortLabel: 'Titles',
    description: 'Generates up to 3 policy-checked title ideas per channel (eBay, Facebook, Mercari, Whatnot, Reverb). Never auto-applied.',
    untouchedSummary: 'Picking a suggestion updates only that channel title in your draft. Description, specifics, price, quantity, shipping, and photos stay untouched.',
    allowedFields: Object.freeze(['channel_titles']),
    previewMode: 'title_picker'
  }),
  [AI_SCOPE_IDS.FULL_OPTIMIZE]: Object.freeze({
    id: AI_SCOPE_IDS.FULL_OPTIMIZE,
    label: 'Full optimize',
    shortLabel: 'Full Optimize',
    description: 'Runs full AI listing optimization for the active channel (may update channel title, description HTML/plain text, Facebook relist title, and tags/hashtags).',
    untouchedSummary: 'Deterministic pricing guidance is preserved. Item price, cost basis, quantity, category, condition, aspects/specifics, shipping, photos, and live eBay listings stay untouched until you Apply and Save.',
    allowedFields: Object.freeze([
      'channel_title',
      'description_html',
      'insert_html',
      'description_plain_text',
      'relist_title',
      'hashtags',
      'product_tags',
      'platform_payload'
    ]),
    previewMode: 'diff'
  })
});

export const DISALLOWED_PLATFORM_MUTATION_KEYS = Object.freeze([
  'price',
  'quantity',
  'photos',
  'image_url',
  'image_urls',
  'images',
  'category_id',
  'category',
  'unit_price',
  'current_list_price',
  'suggested_list_price',
  'min_sell_price',
  'floor_price',
  'target_net',
  'shipping_cost',
  'buyer_shipping_cost',
  'est_shipping_cost',
  'ebay_listing_id',
  'aspects',
  'ebay_aspects',
  'condition_descriptors'
]);

const DISALLOWED_PLATFORM_MUTATION_SET = new Set(DISALLOWED_PLATFORM_MUTATION_KEYS);

export function isValidAiScope(scope) {
  const key = String(scope || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(AI_SCOPES, key);
}

export function getAiScopeConfig(scope) {
  const key = String(scope || '').trim().toLowerCase();
  return isValidAiScope(key) ? AI_SCOPES[key] : null;
}

function sanitizeTextLine(raw, flags = {}) {
  let text = sanitizeNoEmDash(stripInternalTrackingNotes(String(raw == null ? '' : raw))).trim();
  if (flags.isCustomJersey && text) {
    text = scrubCustomJerseyClaims(text);
  }
  return text;
}

export function normalizeFeaturesValue(raw, flags = {}) {
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.split(/\r?\n/);
  }
  const cleaned = [];
  const seen = new Set();
  for (const entry of items) {
    const stripped = String(entry == null ? '' : entry).replace(/^\s*[-*\u2022]+\s*/, '').trim();
    const safe = sanitizeTextLine(stripped, flags);
    if (!safe) continue;
    const dedupeKey = safe.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    cleaned.push(safe);
  }
  return cleaned.join('\n');
}

export function normalizeKeyValueLines(raw, flags = {}) {
  const pairs = [];
  const pushPair = (label, value) => {
    const k = sanitizeTextLine(label, flags).replace(/:+$/, '').trim();
    const v = sanitizeTextLine(value, flags).trim();
    if (!k || !v) return;
    if (/^(?:n\/a|none|null|undefined)$/i.test(v)) return;
    pairs.push(`${k}: ${v}`);
  };

  if (typeof raw === 'string') {
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      pushPair(line.slice(0, idx), line.slice(idx + 1));
    }
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry === 'object' && 'label' in entry) {
        pushPair(entry.label, entry.value);
      } else if (typeof entry === 'string') {
        const idx = entry.indexOf(':');
        if (idx !== -1) pushPair(entry.slice(0, idx), entry.slice(idx + 1));
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      pushPair(k, v);
    }
  }

  return pairs.join('\n');
}

function normalizeTagArray(raw, flags = {}) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\n,]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = sanitizeTextLine(item, flags);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function normalizeSingleChannelTitle(raw, itemData = {}, options = {}, fieldLabel = 'channel_title', clampedFields = null) {
  const cleaned = normalizeListingTitleTokens(
    sanitizeNoEmDash(stripInternalTrackingNotes(String(raw == null ? '' : raw))).trim(),
    itemData,
    options
  );
  if (!cleaned) return '';
  if (computeUtf16Length(cleaned) > EBAY_FIELD_LIMITS.title) {
    const clamped = clampEbayFieldValue('title', cleaned);
    if (clamped.clamped && Array.isArray(clampedFields)) {
      clampedFields.push({
        field: fieldLabel,
        original_length: clamped.original_length,
        clamped_length: clamped.clamped_length,
        limit: clamped.limit
      });
    }
    return clamped.value;
  }
  return cleaned;
}

function stripDisallowedPayloadKeys(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const clean = {};
  for (const [k, v] of Object.entries(payload)) {
    if (DISALLOWED_PLATFORM_MUTATION_SET.has(k)) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Server-side and client-side contractual enforcement of AI scope field sets.
 * Any own property on rawOutput not listed in AI_SCOPES[scopeId].allowedFields
 * is omitted from `proposed` and recorded in `ignored_out_of_scope_fields`.
 */
export function enforceAiScopeFields(scopeId, rawOutput, { itemData = {}, platform = 'ebay' } = {}) {
  const normalizedScope = String(scopeId || '').trim().toLowerCase();
  const config = getAiScopeConfig(normalizedScope);
  if (!config) {
    throw Object.assign(
      new Error(`Invalid AI scope "${scopeId}". Allowed scopes: ${AI_SCOPE_ORDER.join(', ')}.`),
      { statusCode: 400 }
    );
  }

  const allowedSet = new Set(config.allowedFields);
  const input = (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) ? rawOutput : {};
  const flags = detectItemVariantFlags(itemData, itemData);
  const proposed = {};
  const ignoredOutOfScope = [];
  const clampedFields = [];

  for (const key of Object.keys(input)) {
    if (!allowedSet.has(key)) {
      ignoredOutOfScope.push(key);
    }
  }

  for (const field of config.allowedFields) {
    if (!Object.prototype.hasOwnProperty.call(input, field)) continue;
    const rawVal = input[field];

    if (field === 'condition_subheader') {
      const cleaned = sanitizeTextLine(rawVal, flags);
      const clamped = clampEbayFieldValue('conditionDescription', cleaned);
      if (clamped.clamped) {
        clampedFields.push({
          field: 'condition_subheader',
          original_length: clamped.original_length,
          clamped_length: clamped.clamped_length,
          limit: clamped.limit
        });
      }
      proposed[field] = clamped.value;
    } else if (field === 'description') {
      proposed[field] = sanitizeTextLine(rawVal, flags);
    } else if (field === 'features') {
      proposed[field] = normalizeFeaturesValue(rawVal, flags);
    } else if (field === 'specs') {
      const lines = normalizeKeyValueLines(rawVal, flags);
      if (!lines) {
        proposed[field] = '';
      } else {
        const clampedLines = [];
        for (const line of lines.split('\n')) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const kRaw = line.slice(0, idx).trim();
          const vRaw = line.slice(idx + 1).trim();
          const kClamp = clampEbayFieldValue('aspectName', kRaw);
          const vClamp = clampEbayFieldValue('aspectValue', vRaw);
          if (kClamp.clamped) {
            clampedFields.push({
              field: `spec_name:${kClamp.value}`,
              original_length: kClamp.original_length,
              clamped_length: kClamp.clamped_length,
              limit: kClamp.limit
            });
          }
          if (vClamp.clamped) {
            clampedFields.push({
              field: `spec:${kClamp.value}`,
              original_length: vClamp.original_length,
              clamped_length: vClamp.clamped_length,
              limit: vClamp.limit
            });
          }
          if (kClamp.value && vClamp.value) {
            clampedLines.push(`${kClamp.value}: ${vClamp.value}`);
          }
        }
        proposed[field] = clampedLines.join('\n');
      }
    } else if (field === 'compatibility') {
      proposed[field] = normalizeKeyValueLines(rawVal, flags);
    } else if (field === 'channel_titles') {
      const source = (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) ? rawVal : {};
      const byChannel = {};
      for (const chKey of Object.keys(source)) {
        const lower = chKey.toLowerCase();
        if (!SUPPORTED_PLATFORMS.includes(lower)) {
          ignoredOutOfScope.push(`channel_titles.${chKey}`);
        }
      }
      for (const ch of SUPPORTED_PLATFORMS) {
        const candidates = Array.isArray(source[ch])
          ? source[ch]
          : (typeof source[ch] === 'string' && source[ch].trim() ? [source[ch]] : []);
        const valid = [];
        const seen = new Set();
        for (const cand of candidates) {
          const norm = normalizeSingleChannelTitle(cand, itemData, {}, `channel_titles.${ch}`, clampedFields);
          if (!norm) continue;
          const lower = norm.toLowerCase();
          if (seen.has(lower)) continue;
          seen.add(lower);
          valid.push(norm);
          if (valid.length >= 3) break;
        }
        byChannel[ch] = valid;
      }
      proposed.channel_titles = byChannel;
    } else if (field === 'channel_title') {
      const norm = normalizeSingleChannelTitle(rawVal, itemData, {}, 'channel_title', clampedFields);
      if (norm) proposed.channel_title = norm;
    } else if (field === 'relist_title') {
      const norm = normalizeSingleChannelTitle(rawVal, itemData, { authVerb: 'Autographed' }, 'relist_title', clampedFields);
      if (norm) proposed.relist_title = norm;
    } else if (field === 'description_html' || field === 'insert_html') {
      let cleanHtml = sanitizeNoEmDash(stripInternalTrackingNotes(sanitizeListingHtml(String(rawVal == null ? '' : rawVal))));
      if (flags.isCustomJersey && cleanHtml) {
        cleanHtml = scrubCustomJerseyClaims(cleanHtml);
      }
      const htmlClamp = clampEbayFieldValue('offerListingDescription', cleanHtml);
      if (htmlClamp.clamped) {
        clampedFields.push({
          field,
          original_length: htmlClamp.original_length,
          clamped_length: htmlClamp.clamped_length,
          limit: htmlClamp.limit
        });
      }
      if (htmlClamp.value) proposed[field] = htmlClamp.value;
    } else if (field === 'description_plain_text') {
      let cleanPlain = sanitizeNoEmDash(stripInternalTrackingNotes(String(rawVal == null ? '' : rawVal).replace(/<[^>]+>/g, ' ')));
      if (flags.isCustomJersey && cleanPlain) {
        cleanPlain = scrubCustomJerseyClaims(cleanPlain);
      }
      if (cleanPlain) proposed[field] = cleanPlain.trim();
    } else if (field === 'hashtags' || field === 'product_tags') {
      proposed[field] = normalizeTagArray(rawVal, flags);
    } else if (field === 'platform_payload') {
      const safePayload = stripDisallowedPayloadKeys(rawVal);
      if (safePayload) {
        if (rawVal && typeof rawVal === 'object') {
          for (const pk of Object.keys(rawVal)) {
            if (DISALLOWED_PLATFORM_MUTATION_SET.has(pk)) {
              ignoredOutOfScope.push(`platform_payload.${pk}`);
            }
          }
        }
        if (platform === 'ebay' || safePayload.item_specifics || safePayload.condition_description !== undefined) {
          if (typeof safePayload.title === 'string') {
            const c = clampEbayFieldValue('title', safePayload.title);
            safePayload.title = c.value;
            if (c.clamped) clampedFields.push({ field: 'platform_payload.title', original_length: c.original_length, clamped_length: c.clamped_length, limit: c.limit });
          }
          if (typeof safePayload.subtitle === 'string') {
            const c = clampEbayFieldValue('subtitle', safePayload.subtitle);
            safePayload.subtitle = c.value;
            if (c.clamped) clampedFields.push({ field: 'platform_payload.subtitle', original_length: c.original_length, clamped_length: c.clamped_length, limit: c.limit });
          }
          if (typeof safePayload.sku === 'string') {
            const c = clampEbayFieldValue('sku', safePayload.sku);
            safePayload.sku = c.value;
            if (c.clamped) clampedFields.push({ field: 'platform_payload.sku', original_length: c.original_length, clamped_length: c.clamped_length, limit: c.limit });
          }
          if (typeof safePayload.condition_description === 'string') {
            const c = clampEbayFieldValue('conditionDescription', safePayload.condition_description);
            safePayload.condition_description = c.value;
            if (c.clamped) clampedFields.push({ field: 'platform_payload.condition_description', original_length: c.original_length, clamped_length: c.clamped_length, limit: c.limit });
          }
          if (safePayload.item_specifics && typeof safePayload.item_specifics === 'object' && !Array.isArray(safePayload.item_specifics)) {
            const aspClamped = clampEbayAspects(safePayload.item_specifics, { arrayValues: false });
            safePayload.item_specifics = aspClamped.aspects;
            for (const cf of aspClamped.clamped_fields) clampedFields.push(cf);
          }
          if (typeof safePayload.description_html === 'string') {
            const san = sanitizeListingHtml(safePayload.description_html);
            const c = clampEbayFieldValue('offerListingDescription', san);
            safePayload.description_html = c.value;
            if (c.clamped) clampedFields.push({ field: 'platform_payload.description_html', original_length: c.original_length, clamped_length: c.clamped_length, limit: c.limit });
          }
        }
        proposed.platform_payload = safePayload;
      }
    }
  }

  return {
    scope: normalizedScope,
    platform: SUPPORTED_PLATFORMS.includes(platform) ? platform : 'ebay',
    allowed_fields: [...config.allowedFields],
    proposed,
    ignored_out_of_scope_fields: ignoredOutOfScope,
    clamped_fields: clampedFields
  };
}

function normalizeCompareValue(val) {
  if (Array.isArray(val)) return val.map(v => String(v == null ? '' : v).trim()).filter(Boolean).join(', ');
  return String(val == null ? '' : val).replace(/\r\n/g, '\n').trim();
}

/**
 * Computes field-level before/after diff entries strictly within the declared scope.
 * Never reads or returns fields outside AI_SCOPES[scopeId].allowedFields.
 */
export function buildScopeDiffEntries(scopeId, currentSnapshot = {}, proposed = {}, { platform = 'ebay' } = {}) {
  const config = getAiScopeConfig(scopeId);
  if (!config || config.previewMode !== 'diff') return [];

  const safeProposed = (proposed && typeof proposed === 'object') ? proposed : {};
  const diffs = [];
  const skipVisualFields = new Set(['platform_payload', 'insert_html']);
  const platName = getPlatformRules(platform)?.name || platform;

  for (const field of config.allowedFields) {
    if (skipVisualFields.has(field)) continue;
    if (!Object.prototype.hasOwnProperty.call(safeProposed, field)) continue;

    const beforeRaw = currentSnapshot[field];
    const afterRaw = safeProposed[field];
    const beforeNorm = normalizeCompareValue(beforeRaw);
    const afterNorm = normalizeCompareValue(afterRaw);

    if (beforeNorm === afterNorm) continue;

    const baseLabel = AI_FIELD_LABELS[field] || field;
    const label = field === 'channel_title' ? `${platName} Title` : baseLabel;

    diffs.push({
      field,
      label,
      before: beforeNorm,
      after: afterNorm,
      isHtml: field === 'description_html'
    });
  }

  return diffs;
}

/**
 * Returns plain-language field labels for the pre-run "May update:" contract display.
 */
export function getScopeEditableFieldLabels(scopeId, platform = 'ebay') {
  const config = getAiScopeConfig(scopeId);
  if (!config) return [];
  const platName = getPlatformRules(platform)?.name || platform;

  if (scopeId === AI_SCOPE_IDS.FULL_OPTIMIZE) {
    const labels = [`${platName} Title`];
    if (platform === 'facebook') {
      labels.push('14-Day Relist Title', 'Plain-Text Description', 'Product Tags');
    } else if (platform === 'mercari') {
      labels.push('Plain-Text Description', 'Hashtags');
    } else if (platform === 'whatnot') {
      labels.push('Plain-Text Description');
    } else {
      labels.push('Description HTML', 'Plain-Text Description');
    }
    return labels;
  }

  return config.allowedFields
    .filter(f => f !== 'platform_payload' && f !== 'insert_html')
    .map(f => AI_FIELD_LABELS[f] || f);
}

/**
 * Pure state transition helper applying a scoped AI proposal to workspace state.
 * Guarantees out-of-scope fields are never mutated even if present on `proposed`.
 * Title suggestions are never bulk/auto-applied.
 */
export function applyScopedProposalToState(scopeId, currentState = {}, proposed = {}, { platform = 'ebay' } = {}) {
  const config = getAiScopeConfig(scopeId);
  if (!config || !proposed || typeof proposed !== 'object') return currentState;

  if (scopeId === AI_SCOPE_IDS.TITLE_SUGGESTIONS) {
    // Title suggestions must only be applied per channel via applyChannelTitlePick.
    return currentState;
  }

  const next = { ...currentState };
  const allowed = new Set(config.allowedFields);

  const clearStaleDescriptionOverrides = () => {
    next.aiGeneratedMiddleSection = '';
    if (next.aiPlatformPayloads && typeof next.aiPlatformPayloads === 'object') {
      const cleanedPayloads = { ...next.aiPlatformPayloads };
      for (const [k, entry] of Object.entries(cleanedPayloads)) {
        if (!entry || !entry.payload) continue;
        const p = { ...entry.payload };
        delete p.description_html;
        delete p.insert_html;
        delete p.description_plain_text;
        cleanedPayloads[k] = { ...entry, payload: p };
      }
      next.aiPlatformPayloads = cleanedPayloads;
    }
  };

  if (scopeId === AI_SCOPE_IDS.DESCRIPTION_ONLY || scopeId === AI_SCOPE_IDS.LISTING_COPY) {
    let descriptionChanged = false;
    if (allowed.has('condition_subheader') && Object.prototype.hasOwnProperty.call(proposed, 'condition_subheader')) {
      next.conditionSubheader = String(proposed.condition_subheader == null ? '' : proposed.condition_subheader);
      descriptionChanged = true;
    }
    if (allowed.has('features') && Object.prototype.hasOwnProperty.call(proposed, 'features')) {
      next.features = String(proposed.features == null ? '' : proposed.features);
      descriptionChanged = true;
    }
    if (allowed.has('description') && Object.prototype.hasOwnProperty.call(proposed, 'description')) {
      next.description = String(proposed.description == null ? '' : proposed.description);
      descriptionChanged = true;
    }
    if (allowed.has('specs') && Object.prototype.hasOwnProperty.call(proposed, 'specs')) {
      next.specs = String(proposed.specs == null ? '' : proposed.specs);
      descriptionChanged = true;
    }
    if (allowed.has('compatibility') && Object.prototype.hasOwnProperty.call(proposed, 'compatibility')) {
      next.compatibility = String(proposed.compatibility == null ? '' : proposed.compatibility);
      descriptionChanged = true;
    }
    if (descriptionChanged) {
      clearStaleDescriptionOverrides();
    }
    return next;
  }

  if (scopeId === AI_SCOPE_IDS.FULL_OPTIMIZE) {
    const targetPlatform = SUPPORTED_PLATFORMS.includes(platform) ? platform : 'ebay';
    const existingPayloads = (currentState.aiPlatformPayloads && typeof currentState.aiPlatformPayloads === 'object')
      ? currentState.aiPlatformPayloads
      : {};
    const existingEntry = existingPayloads[targetPlatform] || {};
    const rawPayload = proposed.platform_payload ? stripDisallowedPayloadKeys(proposed.platform_payload) : null;
    const nextPayload = {
      ...(existingEntry.payload || {}),
      ...(rawPayload || {})
    };
    if (proposed.channel_title) nextPayload.title = proposed.channel_title;
    if (proposed.relist_title) nextPayload.relist_title = proposed.relist_title;
    if (proposed.description_html) nextPayload.description_html = proposed.description_html;
    if (proposed.insert_html) nextPayload.insert_html = proposed.insert_html;
    if (proposed.description_plain_text) nextPayload.description_plain_text = proposed.description_plain_text;
    if (Array.isArray(proposed.hashtags)) nextPayload.hashtags = [...proposed.hashtags];
    if (Array.isArray(proposed.product_tags)) nextPayload.product_tags = [...proposed.product_tags];

    next.aiPlatformPayloads = {
      ...existingPayloads,
      [targetPlatform]: {
        payload: nextPayload,
        validation: proposed.validation || existingEntry.validation || null,
        rules_version: proposed.rules_version || existingEntry.rules_version || '2026.1'
      }
    };

    if (proposed.channel_title) {
      if (targetPlatform === 'ebay') {
        next.customEbayTitle = proposed.channel_title;
      } else {
        next.customChannelTitles = {
          ...(currentState.customChannelTitles || {}),
          [targetPlatform]: proposed.channel_title
        };
      }
    }
    return next;
  }

  return currentState;
}

/**
 * Applies a single user-picked title suggestion strictly for the specified channel.
 */
export function applyChannelTitlePick(currentState = {}, channel, chosenTitle) {
  const targetChannel = String(channel || '').trim().toLowerCase();
  if (!SUPPORTED_PLATFORMS.includes(targetChannel)) return currentState;
  const cleanTitle = sanitizeNoEmDash(stripInternalTrackingNotes(String(chosenTitle || ''))).trim();
  if (!cleanTitle) return currentState;

  if (targetChannel === 'ebay') {
    return {
      ...currentState,
      customEbayTitle: cleanTitle
    };
  }
  return {
    ...currentState,
    customChannelTitles: {
      ...(currentState.customChannelTitles || {}),
      [targetChannel]: cleanTitle
    }
  };
}

/**
 * Deterministic workspace dirty-state snapshot covering editable draft fields
 * so manual edits and AI-applied edits trigger dirty status identically.
 */
export function buildWorkspaceDirtySnapshot(state = {}) {
  const customTitles = state.customChannelTitles && typeof state.customChannelTitles === 'object'
    ? state.customChannelTitles
    : {};
  return JSON.stringify({
    title: String(state.title ?? ''),
    brand: String(state.brand ?? ''),
    productType: String(state.productType ?? ''),
    condition: String(state.condition ?? ''),
    conditionHeader: String(state.conditionHeader ?? ''),
    conditionSubheader: String(state.conditionSubheader ?? ''),
    features: String(state.features ?? ''),
    specs: String(state.specs ?? ''),
    compatibility: String(state.compatibility ?? ''),
    description: String(state.description ?? ''),
    includedInSale: String(state.includedInSale ?? ''),
    aiGeneratedMiddleSection: String(state.aiGeneratedMiddleSection ?? ''),
    customEbayTitle: String(state.customEbayTitle ?? ''),
    customChannelTitles: {
      facebook: String(customTitles.facebook ?? ''),
      mercari: String(customTitles.mercari ?? ''),
      whatnot: String(customTitles.whatnot ?? ''),
      reverb: String(customTitles.reverb ?? '')
    },
    aiOptimizedKeys: state.aiPlatformPayloads && typeof state.aiPlatformPayloads === 'object'
      ? Object.keys(state.aiPlatformPayloads).sort().map(k => {
          const p = state.aiPlatformPayloads[k]?.payload || {};
          return [
            k,
            String(p.title ?? ''),
            String(p.relist_title ?? ''),
            String(p.description_html ?? ''),
            String(p.description_plain_text ?? ''),
            Array.isArray(p.hashtags) ? p.hashtags.join(',') : '',
            Array.isArray(p.product_tags) ? p.product_tags.join(',') : ''
          ];
        })
      : []
  });
}
