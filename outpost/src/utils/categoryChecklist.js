import {
  dedupeAspectMapKeys,
  normalizeAspectDefs,
  normalizeAspectKey,
  resolveAspectValueFromItem,
  matchAllowedAspectValue
} from './ebayAspectsForm.js';
import { cleanBrandValue } from './ebayTemplate.js';

export const CATEGORY_27261_ID = '27261';

export const CHECKLIST_OWNER_HEADER = Object.freeze({
  line: 'Category specifics check: reviews required and helpful item details before saving or pushing; click Jump to focus any field ($0.00).',
  cost: '$0.00'
});

const BATS_PRIORITY_ASPECT_KEYS = Object.freeze([
  'autograph format',
  'autograph type',
  'autograph authentication',
  'authentication',
  'authenticator',
  'brand',
  'player',
  'player athlete',
  'athlete',
  'team',
  'sports team',
  'sport',
  'bat length',
  'length',
  'size',
  'signed',
  'original reprint',
  'original licensed reprint'
]);

const BATS_BASELINE_CHECKS = Object.freeze([
  { name: 'Brand', required: false, mode: 'FREE_TEXT', values: [] },
  { name: 'Player', required: false, mode: 'FREE_TEXT', values: [] },
  { name: 'Autograph Format', required: false, mode: 'FREE_TEXT', values: [] },
  { name: 'Bat Length', required: false, mode: 'FREE_TEXT', values: [] },
  { name: 'Autograph Authentication', required: false, mode: 'FREE_TEXT', values: [] }
]);

const ASPECT_ALIAS_MAP = Object.freeze({
  'autograph format': ['autograph format', 'autograph type', 'signed'],
  'autograph type': ['autograph type', 'autograph format', 'signed'],
  'signed': ['signed', 'autographed', 'autograph format', 'autograph type'],
  'bat length': ['bat length', 'length', 'size'],
  'length': ['length', 'bat length', 'size'],
  'size': ['size', 'bat length', 'length'],
  'autograph authentication': ['autograph authentication', 'authentication', 'authenticator', 'certification number', 'cert number'],
  'authentication': ['authentication', 'autograph authentication', 'authenticator', 'certification number', 'cert number'],
  'authenticator': ['authenticator', 'autograph authentication', 'authentication', 'certification number', 'cert number'],
  'brand': ['brand'],
  'player': ['player', 'player athlete', 'athlete', 'signer', 'player name'],
  'player athlete': ['player athlete', 'player', 'athlete', 'signer', 'player name'],
  'athlete': ['athlete', 'player athlete', 'player', 'signer', 'player name'],
  'team': ['team', 'sports team'],
  'sports team': ['sports team', 'team'],
  'sport': ['sport']
});

/**
 * Generates the exact DOM input ID used by EbayAspectFields.jsx.
 */
export function buildAspectInputId(aspectName) {
  return `listing-aspect-${String(aspectName || '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase()}`;
}

function safeParseAttrs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function formatDisplayValue(val) {
  if (Array.isArray(val)) {
    return val.map(v => String(v == null ? '' : v).trim()).filter(Boolean).join(', ');
  }
  return String(val == null ? '' : val).trim();
}

function parseSpecValue(specsText, matcherFn) {
  for (const line of String(specsText || '').split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = normalizeAspectKey(line.slice(0, idx));
    const val = line.slice(idx + 1).trim();
    if (key && val && matcherFn(key, val)) return val;
  }
  return '';
}

function makeChecklistId(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'aspect';
}

/**
 * Plain-English condition policy summary with zero internal policy IDs or raw API names.
 */
export function evaluateConditionPolicySummary(categoryConditions, categoryId = '') {
  if (categoryConditions?.policy_not_required === true) {
    return {
      status: 'standard_allowed',
      tone: 'emerald',
      label: 'Standard conditions allowed',
      note: 'Standard item conditions are allowed for this category with no extra condition fields required.'
    };
  }
  if (Array.isArray(categoryConditions?.condition_options) && categoryConditions.condition_options.length > 0) {
    if (categoryConditions.requires_descriptors === true) {
      return {
        status: 'descriptors_available',
        tone: 'cyan',
        label: 'Category condition details active',
        note: 'Select an allowed condition and fill any extra condition details shown on the Listing tab.'
      };
    }
    return {
      status: 'options_loaded',
      tone: 'emerald',
      label: 'Standard category conditions apply',
      note: `${categoryConditions.condition_options.length} condition options are available for this category.`
    };
  }
  return {
    status: 'pending',
    tone: 'slate',
    label: 'Standard conditions available',
    note: categoryId
      ? 'Standard item conditions can be selected and saved.'
      : 'Select a category on the Listing tab to confirm condition guidance.'
  };
}

/**
 * Read-only capability status rows gated on capability_flags.
 * Never prints raw scope names or makes network calls when ungranted.
 */
export function evaluateCapabilityStatusRows(capabilityFlags = null) {
  const catalogReady = Boolean(capabilityFlags?.catalog_mapping);
  const extrasReady = Boolean(capabilityFlags?.listing_extras);
  return [
    {
      key: 'catalog_mapping',
      label: 'Catalog & SKU matching',
      ready: catalogReady,
      statusText: catalogReady
        ? 'Ready (read-only checks enabled)'
        : 'Available after updating eBay permissions'
    },
    {
      key: 'listing_extras',
      label: 'Extra listing checks',
      ready: extrasReady,
      statusText: extrasReady
        ? 'Ready (extra pre-publish checks enabled)'
        : 'Available after updating eBay permissions'
    }
  ];
}

function buildNormalizedAspectLookup(dedupedAspects) {
  const byKey = new Map();
  for (const [k, v] of Object.entries(dedupedAspects || {})) {
    const norm = normalizeAspectKey(k);
    if (!norm) continue;
    const text = formatDisplayValue(v);
    if (text) byKey.set(norm, text);
  }
  return byKey;
}

function resolveVerifiedState(item, form, parsedAttrs) {
  const srcForm = form && typeof form === 'object' ? form : {};
  const srcItem = item && typeof item === 'object' ? item : {};
  const rawBrand = srcForm.brand ?? srcItem.brand ?? parsedAttrs.brand ?? '';
  const cleanBrand = cleanBrandValue(rawBrand);
  return {
    athlete_person: String(srcForm.athlete_person ?? srcItem.athlete_person ?? parsedAttrs.athlete_person ?? '').trim(),
    team_or_band: String(srcForm.team_or_band ?? srcItem.team_or_band ?? parsedAttrs.team_or_band ?? '').trim(),
    sport_genre: String(srcForm.sport_genre ?? srcItem.sport_genre ?? parsedAttrs.sport_genre ?? '').trim(),
    authenticator: String(srcForm.authenticator ?? srcItem.authenticator ?? parsedAttrs.authenticator ?? '').trim(),
    cert_number: String(srcForm.cert_number ?? srcItem.cert_number ?? parsedAttrs.cert_number ?? '').trim(),
    cert_verified: Boolean(srcForm.cert_verified ?? srcItem.cert_verified ?? parsedAttrs.cert_verified),
    inscription: String(srcForm.inscription ?? srcItem.inscription ?? parsedAttrs.inscription ?? '').trim(),
    size: String(srcForm.size ?? srcItem.size ?? parsedAttrs.size ?? '').trim(),
    brand: cleanBrand,
    specs: String(srcForm.specs ?? srcItem.specs ?? parsedAttrs.specs ?? '').trim(),
    isCustomJersey: Boolean(srcForm.is_custom_jersey ?? srcItem.is_custom_jersey ?? parsedAttrs.is_custom_jersey),
    isPickguardSignedGuitar: Boolean(srcForm.is_pickguard_guitar ?? srcItem.is_pickguard_guitar ?? parsedAttrs.is_pickguard_guitar)
  };
}

function resolveChecklistValue(aspectName, { aspectLookup, verifiedState, isBatsCategory }) {
  const norm = normalizeAspectKey(aspectName);
  const aliases = ASPECT_ALIAS_MAP[norm] || [norm];

  // Verified record tokens take priority over generic/AI aspect values for Brand and Authenticator.
  if (norm === 'brand' && verifiedState.brand) {
    return { value: verifiedState.brand, source: 'verified' };
  }
  if ((norm === 'player' || norm === 'player athlete' || norm === 'athlete') && verifiedState.athlete_person) {
    return { value: verifiedState.athlete_person, source: 'verified' };
  }
  if ((norm === 'autograph authentication' || norm === 'authentication' || norm === 'authenticator') && (verifiedState.authenticator || verifiedState.cert_number)) {
    const authText = verifiedState.authenticator && verifiedState.cert_number
      ? `${verifiedState.authenticator} #${verifiedState.cert_number}`
      : (verifiedState.authenticator || `#${verifiedState.cert_number}`);
    return { value: authText, source: 'verified' };
  }
  if (norm === 'certification number' && verifiedState.cert_number) {
    return { value: verifiedState.cert_number, source: 'verified' };
  }
  if ((norm === 'team' || norm === 'sports team') && verifiedState.team_or_band) {
    return { value: verifiedState.team_or_band, source: 'verified' };
  }
  if (norm === 'sport' && verifiedState.sport_genre) {
    return { value: verifiedState.sport_genre, source: 'verified' };
  }

  for (const alias of aliases) {
    if (aspectLookup.has(alias)) {
      const candidate = aspectLookup.get(alias);
      if (norm === 'brand') {
        const cleaned = cleanBrandValue(candidate);
        if (cleaned) return { value: cleaned, source: 'aspect' };
      } else if (candidate) {
        return { value: candidate, source: 'aspect' };
      }
    }
  }

  if (isBatsCategory && (norm === 'bat length' || norm === 'length' || norm === 'size')) {
    if (verifiedState.size) return { value: verifiedState.size, source: 'verified' };
    const fromSpec = parseSpecValue(verifiedState.specs, (k, v) =>
      k === 'bat length' || k === 'length' || (k === 'size' && /\d/.test(v))
    );
    if (fromSpec) return { value: fromSpec, source: 'spec' };
  }

  const fromItem = resolveAspectValueFromItem(aspectName, verifiedState);
  if (fromItem) return { value: formatDisplayValue(fromItem), source: 'verified' };

  return { value: '', source: '' };
}

function plainPromptForAspect(name, required, hasValue, invalidSelection, isBatsCategory) {
  const norm = normalizeAspectKey(name);
  if (invalidSelection) {
    return `Choose a listed option for ${String(name || '').toLowerCase()}`;
  }
  if (norm === 'brand') return hasValue ? 'Brand confirmed' : 'Confirm brand';
  if (norm === 'autograph format' || norm === 'autograph type' || norm === 'signed') {
    return hasValue ? 'Autograph type set' : 'Missing autograph type';
  }
  if (isBatsCategory && (norm === 'bat length' || norm === 'length' || norm === 'size')) {
    return hasValue ? 'Bat length set' : 'Confirm bat length';
  }
  if (norm === 'autograph authentication' || norm === 'authentication' || norm === 'authenticator' || norm === 'certification number') {
    return hasValue ? 'Authenticator details confirmed' : 'Missing authenticator details';
  }
  if (norm === 'player' || norm === 'player athlete' || norm === 'athlete') {
    return hasValue ? 'Player confirmed' : 'Confirm player name';
  }
  if (norm === 'team' || norm === 'sports team') {
    return hasValue ? 'Team set' : 'Confirm team';
  }
  if (norm === 'sport') {
    return hasValue ? 'Sport set' : 'Confirm sport';
  }
  if (hasValue) return `${name} set`;
  return required ? `Missing ${String(name || '').toLowerCase()}` : `Confirm ${String(name || '').toLowerCase()}`;
}

function buildItemEntry(def, ctx) {
  const name = String(def?.name || '').trim();
  const norm = normalizeAspectKey(name);
  const priority = def?.required ? 'required' : 'recommended';
  const mode = String(def?.mode || 'FREE_TEXT').trim().toUpperCase();
  const allowedValues = Array.isArray(def?.values) ? def.values : [];
  const { value, source } = resolveChecklistValue(name, ctx);
  const hasValue = Boolean(value);

  // Validate SELECTION_ONLY values against taxonomy choices when an aspect value is checked directly.
  let invalidSelection = false;
  if (hasValue && mode === 'SELECTION_ONLY' && allowedValues.length > 0 && source === 'aspect') {
    const matched = matchAllowedAspectValue(allowedValues, value);
    if (!matched) invalidSelection = true;
  }

  let status = 'complete';
  if (invalidSelection) status = 'needs_review';
  else if (!hasValue) status = 'missing';

  const label = plainPromptForAspect(name, Boolean(def?.required), hasValue, invalidSelection, ctx.isBatsCategory);
  let detail = '';
  if (invalidSelection) {
    detail = `Pick one of the listed choices for ${name}.`;
  } else if (!hasValue) {
    detail = def?.required
      ? `Required before publishing. Add ${name} on the Listing tab.`
      : `Recommended detail to help buyers find this item.`;
  } else if (source === 'verified') {
    detail = `Matches verified record: ${value}`;
  } else {
    detail = `Current value: ${value}`;
  }

  return {
    id: makeChecklistId(name),
    aspectName: name,
    normalizedKey: norm,
    label,
    status,
    priority,
    mode,
    currentValue: value,
    source,
    detail,
    tab: 'listing',
    anchorId: 'fix-anchor-ebay-specifics',
    focusInputId: buildAspectInputId(name)
  };
}

/**
 * Pure edit-time checklist evaluator for Category 27261 (Bats) and sensible degradation
 * for other categories (such as 27269). Zero network calls, zero React/DOM dependencies.
 */
export function evaluateCategoryChecklist({
  item = null,
  form = null,
  aspectDefs = [],
  categoryConditions = null,
  capabilityFlags = null
} = {}) {
  const parsedAttrs = safeParseAttrs(item?.attributes);
  const categoryId = String(form?.category_id || item?.category_id || parsedAttrs?.category_id || '').trim();
  const isBatsCategory = categoryId === CATEGORY_27261_ID;

  const rawAspects = form?.ebay_aspects || item?.ebay_aspects || parsedAttrs?.ebay_aspects || {};
  const dedupedAspects = dedupeAspectMapKeys(rawAspects);
  const aspectLookup = buildNormalizedAspectLookup(dedupedAspects);
  const verifiedState = resolveVerifiedState(item, form, parsedAttrs);

  let normalizedDefs = [];
  if (Array.isArray(aspectDefs)) {
    normalizedDefs = normalizeAspectDefs(
      aspectDefs.filter(d => d?.required),
      aspectDefs.filter(d => !d?.required)
    );
  } else if (aspectDefs && typeof aspectDefs === 'object') {
    normalizedDefs = normalizeAspectDefs(aspectDefs.required, aspectDefs.recommended);
  }

  const ctx = { aspectLookup, verifiedState, isBatsCategory };
  const items = [];
  let emptyNote = '';

  if (normalizedDefs.length > 0) {
    const requiredDefs = normalizedDefs.filter(d => d.required);
    const recommendedDefs = normalizedDefs.filter(d => !d.required);

    for (const def of requiredDefs) {
      items.push(buildItemEntry(def, ctx));
    }

    if (isBatsCategory) {
      const sortedRec = [...recommendedDefs].sort((a, b) => {
        const ai = BATS_PRIORITY_ASPECT_KEYS.indexOf(normalizeAspectKey(a.name));
        const bi = BATS_PRIORITY_ASPECT_KEYS.indexOf(normalizeAspectKey(b.name));
        const ar = ai === -1 ? 999 : ai;
        const br = bi === -1 ? 999 : bi;
        return ar - br;
      });
      for (const def of sortedRec.slice(0, 10)) {
        items.push(buildItemEntry(def, ctx));
      }

      const presentNorms = new Set(items.map(it => it.normalizedKey));
      const hasAutographType = ['autograph format', 'autograph type', 'signed'].some(k => presentNorms.has(k));
      const hasBatLength = ['bat length', 'length', 'size'].some(k => presentNorms.has(k));
      const hasAuth = ['autograph authentication', 'authentication', 'authenticator', 'certification number'].some(k => presentNorms.has(k));

      if (!hasAutographType) {
        items.push(buildItemEntry({ name: 'Autograph Format', required: false, mode: 'FREE_TEXT', values: [] }, ctx));
      }
      if (!hasBatLength) {
        items.push(buildItemEntry({ name: 'Bat Length', required: false, mode: 'FREE_TEXT', values: [] }, ctx));
      }
      if (!hasAuth) {
        items.push(buildItemEntry({ name: 'Autograph Authentication', required: false, mode: 'FREE_TEXT', values: [] }, ctx));
      }
    } else {
      for (const def of recommendedDefs.slice(0, 6)) {
        items.push(buildItemEntry(def, ctx));
      }
    }
  } else if (isBatsCategory) {
    for (const def of BATS_BASELINE_CHECKS) {
      items.push(buildItemEntry(def, ctx));
    }
  } else {
    emptyNote = categoryId
      ? 'Item specifics checklist will appear once category details load.'
      : 'Select a category on the Listing tab to check item specifics.';
  }

  const requiredItems = items.filter(it => it.priority === 'required');
  const recommendedItems = items.filter(it => it.priority === 'recommended');
  const requiredMissingCount = requiredItems.filter(it => it.status !== 'complete').length;
  const recommendedMissingCount = recommendedItems.filter(it => it.status !== 'complete').length;

  return {
    categoryId,
    isBatsCategory,
    header: CHECKLIST_OWNER_HEADER,
    conditionPolicy: evaluateConditionPolicySummary(categoryConditions, categoryId),
    capabilityRows: evaluateCapabilityStatusRows(capabilityFlags),
    items,
    requiredCount: requiredItems.length,
    requiredMissingCount,
    recommendedCount: recommendedItems.length,
    recommendedMissingCount,
    actionCount: requiredMissingCount + recommendedMissingCount,
    emptyNote
  };
}
