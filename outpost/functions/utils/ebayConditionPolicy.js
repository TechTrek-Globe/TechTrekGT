/**
 * ebayConditionPolicy.js - Shared, client-safe condition mapping and eBay Sell Metadata
 * get_item_condition_policies normalization helpers.
 *
 * Pure ESM: no env bindings, no network calls, no Workers globals. Imported by both
 * Worker handlers (tokenHelper.js, category-conditions.js, create-listing.js) and React
 * components (ListingCopyModal.jsx, ListingDetailsForm.jsx).
 */

export const INVENTORY_CONDITION_BY_ID = Object.freeze({
  '1000': 'NEW',
  '1500': 'NEW_OTHER',
  '1750': 'NEW_WITH_DEFECTS',
  '2000': 'MANUFACTURER_REFURBISHED',
  '2010': 'EXCELLENT_REFURBISHED',
  '2020': 'VERY_GOOD_REFURBISHED',
  '2030': 'GOOD_REFURBISHED',
  '2500': 'REFURBISHED',
  '2750': 'LIKE_NEW',
  '3000': 'USED_GOOD',
  '4000': 'USED_VERY_GOOD',
  '5000': 'USED_GOOD',
  '6000': 'USED_ACCEPTABLE',
  '7000': 'FOR_PARTS_OR_NOT_WORKING'
});

export const INVENTORY_CONDITION_ENUMS = Object.freeze([
  'NEW',
  'LIKE_NEW',
  'NEW_OTHER',
  'NEW_WITH_DEFECTS',
  'MANUFACTURER_REFURBISHED',
  'CERTIFIED_REFURBISHED',
  'EXCELLENT_REFURBISHED',
  'VERY_GOOD_REFURBISHED',
  'GOOD_REFURBISHED',
  'REFURBISHED',
  'USED_EXCELLENT',
  'USED_VERY_GOOD',
  'USED_GOOD',
  'USED_ACCEPTABLE',
  'FOR_PARTS_OR_NOT_WORKING'
]);

export const OUTPOST_LABEL_BY_ENUM = Object.freeze({
  NEW: 'New / Unopened',
  LIKE_NEW: 'Like New',
  NEW_OTHER: 'Like New',
  NEW_WITH_DEFECTS: 'Like New',
  MANUFACTURER_REFURBISHED: 'Like New',
  CERTIFIED_REFURBISHED: 'Like New',
  EXCELLENT_REFURBISHED: 'Like New',
  VERY_GOOD_REFURBISHED: 'Like New',
  GOOD_REFURBISHED: 'Like New',
  REFURBISHED: 'Like New',
  USED_EXCELLENT: 'Excellent',
  USED_VERY_GOOD: 'Very Good',
  USED_GOOD: 'Good',
  USED_ACCEPTABLE: 'Flawed / As-Is',
  FOR_PARTS_OR_NOT_WORKING: 'Flawed / As-Is'
});

const INVENTORY_ENUM_SET = new Set(INVENTORY_CONDITION_ENUMS);

const EXACT_LABEL_BY_TEXT = Object.freeze({
  'excellent': { id: '2500', enum: 'USED_EXCELLENT' },
  'flawed / as-is': { id: '7000', enum: 'FOR_PARTS_OR_NOT_WORKING' },
  'flawed/as-is': { id: '7000', enum: 'FOR_PARTS_OR_NOT_WORKING' },
  'flawed': { id: '7000', enum: 'FOR_PARTS_OR_NOT_WORKING' },
  'as-is': { id: '7000', enum: 'FOR_PARTS_OR_NOT_WORKING' },
  'as is': { id: '7000', enum: 'FOR_PARTS_OR_NOT_WORKING' },
  'mint': { id: '2750', enum: 'LIKE_NEW' },
  'near mint': { id: '2750', enum: 'LIKE_NEW' },
  'authentic used / game-used': { id: '3000', enum: 'USED_GOOD' },
  'authentic used': { id: '3000', enum: 'USED_GOOD' },
  'new / unopened': { id: '1000', enum: 'NEW' },
  'brand new': { id: '1000', enum: 'NEW' },
  'new': { id: '1000', enum: 'NEW' },
  'new with tags': { id: '1000', enum: 'NEW' },
  'new with box': { id: '1000', enum: 'NEW' },
  'new in box': { id: '1000', enum: 'NEW' },
  'nwt': { id: '1000', enum: 'NEW' },
  'nib': { id: '1000', enum: 'NEW' },
  'factory sealed': { id: '1000', enum: 'NEW' },
  'sealed': { id: '1000', enum: 'NEW' },
  'new other': { id: '1500', enum: 'NEW_OTHER' },
  'new other (see details)': { id: '1500', enum: 'NEW_OTHER' },
  'new without tags': { id: '1500', enum: 'NEW_OTHER' },
  'new without box': { id: '1500', enum: 'NEW_OTHER' },
  'nwot': { id: '1500', enum: 'NEW_OTHER' },
  'open box': { id: '1500', enum: 'NEW_OTHER' },
  'new with defects': { id: '1750', enum: 'NEW_WITH_DEFECTS' },
  'refurbished': { id: '2500', enum: 'REFURBISHED' },
  'seller refurbished': { id: '2500', enum: 'REFURBISHED' },
  'certified refurbished': { id: '2500', enum: 'REFURBISHED' },
  'manufacturer refurbished': { id: '2500', enum: 'REFURBISHED' },
  'pre-owned': { id: '3000', enum: 'USED_GOOD' },
  'preowned': { id: '3000', enum: 'USED_GOOD' },
  'pre owned': { id: '3000', enum: 'USED_GOOD' },
  'used': { id: '3000', enum: 'USED_GOOD' },
  'very good': { id: '4000', enum: 'USED_VERY_GOOD' },
  'good': { id: '5000', enum: 'USED_GOOD' }
});

const PREFERRED_ENUM_ORDER = ['USED_GOOD', 'USED_VERY_GOOD', 'USED_EXCELLENT', 'LIKE_NEW', 'NEW'];
function normalizeLabelKey(conditionText) {
  return String(conditionText == null ? '' : conditionText).trim().toLowerCase().replace(/\s+/g, ' ');
}

function toConditionDigits(value) {
  const s = String(value == null ? '' : value).trim();
  return /^\d{1,14}$/.test(s) ? s : '';
}

function firstDefined(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

/**
 * Resolves numeric eBay ConditionID from explicit ID or human-readable condition text.
 */
export function resolveEbayConditionId(explicitId, conditionText) {
  const explicit = toConditionDigits(explicitId);
  if (explicit) return explicit;

  const rawText = String(conditionText == null ? '' : conditionText).trim();
  const numericText = toConditionDigits(rawText);
  if (numericText) return numericText;

  const exact = EXACT_LABEL_BY_TEXT[normalizeLabelKey(rawText)];
  if (exact) return exact.id;

  const c = rawText.toLowerCase();
  if (c.includes('ungraded')) return '4000';
  if (c.includes('graded')) return '2750';
  if (c.includes('poor')) return '6000';
  if (c.includes('new with defects')) return '1750';
  if (c.includes('new without tags') || c.includes('new without box') || c.includes('new other') || c.includes('open box') || c === 'nwot') return '1500';
  if (c.includes('refurbished')) return '2500';
  if (
    c.includes('authentic used') ||
    c.includes('game-used') ||
    c.includes('game used') ||
    c.includes('game-worn') ||
    c.includes('game worn') ||
    c.includes('stage-played') ||
    c.includes('stage played') ||
    c.includes('stage-used') ||
    c.includes('actual played') ||
    c.includes('pre-owned') ||
    c.includes('preowned') ||
    c.includes('pre owned') ||
    c === 'used'
  ) {
    return '3000';
  }
  if (c.includes('like new') || c.includes('near mint') || c.includes('mint')) {
    return '2750';
  }
  if (
    c.includes('brand new') ||
    c.includes('new with tags') ||
    c.includes('new with box') ||
    c.includes('new in box') ||
    c.includes('factory sealed') ||
    c === 'nwt' ||
    c === 'nib' ||
    c === 'new' ||
    c.includes('unopened') ||
    c.includes('in box')
  ) {
    return '1000';
  }
  if (c.includes('very good')) return '4000';
  if (c.includes('good')) return '5000';
  if (c.includes('acceptable')) return '6000';
  if (c.includes('part') || c.includes('repair')) return '7000';
  return c.includes('used') ? '3000' : '1000';
}

/**
 * Maps a legacy numeric ConditionID / condition text onto a Sell Inventory condition enum.
 * Exact Outpost labels win over numeric lookup and text heuristics.
 */
export function resolveInventoryConditionEnum(conditionId, conditionText) {
  const explicit = toConditionDigits(conditionId);
  if (explicit && INVENTORY_CONDITION_BY_ID[explicit]) {
    return INVENTORY_CONDITION_BY_ID[explicit];
  }

  const rawText = String(conditionText == null ? '' : conditionText).trim();
  const exact = EXACT_LABEL_BY_TEXT[normalizeLabelKey(rawText)];
  if (exact) return exact.enum;

  const upper = rawText.toUpperCase();
  if (/^[A-Z_]+$/.test(upper) && INVENTORY_ENUM_SET.has(upper)) return upper;

  const id = resolveEbayConditionId(explicit || null, rawText);
  return INVENTORY_CONDITION_BY_ID[String(id)] || 'USED_GOOD';
}

export function emptyConditionPolicy(categoryId = '', policyNotRequired = false) {
  return {
    category_id: toConditionDigits(categoryId),
    item_condition_required: false,
    condition_options: [],
    allowed_inventory_conditions: [],
    requires_descriptors: false,
    policy_not_required: Boolean(policyNotRequired),
    fallback: true
  };
}
function hasDescriptorRequirement(option) {
  if (!option || typeof option !== 'object') return false;
  const descriptors = firstDefined(option, [
    'conditionDescriptors',
    'condition_descriptors',
    'conditionDescriptorConstraints',
    'condition_descriptor_constraints'
  ]);
  if (Array.isArray(descriptors) && descriptors.length > 0) return true;
  if (descriptors && typeof descriptors === 'object' && !Array.isArray(descriptors) && Object.keys(descriptors).length > 0) {
    return true;
  }
  const flag = firstDefined(option, ['requiresDescriptors', 'requires_descriptors']);
  return flag === true || flag === 'true';
}

const CARD_DESCRIPTOR_CONDITION_IDS = new Set(['2750', '4000']);
const MAX_DESCRIPTOR_TEXT_LENGTH = 200;

function descriptorText(value) {
  return String(value == null ? '' : value).trim();
}

function parseDescriptorRequiredFlag(raw) {
  if (raw === true) return true;
  if (raw === false) return false;
  const text = descriptorText(raw).toUpperCase();
  if (!text) return null;
  if (text === 'REQUIRED' || text === 'TRUE' || text === 'MANDATORY') return true;
  if (text === 'OPTIONAL' || text === 'RECOMMENDED' || text === 'FALSE' || text === 'NONE') return false;
  return null;
}

function normalizeDescriptorValue(rawValue) {
  if (!rawValue || typeof rawValue !== 'object') return null;
  const id = descriptorText(firstDefined(rawValue, [
    'conditionDescriptorValueId',
    'condition_descriptor_value_id',
    'valueId',
    'value_id',
    'id'
  ]));
  const content = descriptorText(firstDefined(rawValue, [
    'conditionDescriptorValueName',
    'conditionDescriptorValueContent',
    'condition_descriptor_value_name',
    'condition_descriptor_value_content',
    'valueName',
    'value_name',
    'name',
    'content'
  ])) || id;
  if (!id && !content) return null;
  return {
    id: id || content,
    content,
    help_text: descriptorText(firstDefined(rawValue, [
      'conditionDescriptorValueHelpText',
      'condition_descriptor_value_help_text',
      'valueHelpText',
      'helpText',
      'help_text'
    ]))
  };
}

/**
 * Normalizes the conditionDescriptors of one itemConditions entry. The eBay Metadata schema nests
 * mode, cardinality, usage, and maxLength under conditionDescriptorConstraint, so the nested
 * constraint object is read first and top-level camelCase or snake_case keys are fallbacks.
 */
function normalizeConditionDescriptors(option, optionConditionId) {
  const rawDescriptors = firstDefined(option, [
    'conditionDescriptors',
    'condition_descriptors',
    'conditionDescriptorConstraints',
    'condition_descriptor_constraints'
  ]);
  if (!rawDescriptors || typeof rawDescriptors !== 'object') return [];
  const entries = Array.isArray(rawDescriptors) ? rawDescriptors : Object.values(rawDescriptors);
  const normalized = [];
  const seen = new Set();

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const constraint = entry.conditionDescriptorConstraint && typeof entry.conditionDescriptorConstraint === 'object'
      ? entry.conditionDescriptorConstraint
      : (entry.condition_descriptor_constraint && typeof entry.condition_descriptor_constraint === 'object'
        ? entry.condition_descriptor_constraint
        : {});
    const id = descriptorText(firstDefined(entry, [
      'conditionDescriptorId',
      'condition_descriptor_id',
      'descriptorId',
      'id'
    ]));
    if (!id || seen.has(id)) continue;

    const rawValues = firstDefined(entry, [
      'conditionDescriptorValues',
      'condition_descriptor_values',
      'descriptorValues',
      'values'
    ]);
    const rawValueList = Array.isArray(rawValues)
      ? rawValues
      : ((rawValues && typeof rawValues === 'object') ? Object.values(rawValues) : []);
    const values = rawValueList.map(normalizeDescriptorValue).filter(Boolean);

    const rawMode = descriptorText(
      firstDefined(constraint, ['mode', 'conditionDescriptorMode', 'condition_descriptor_mode'])
      ?? firstDefined(entry, ['conditionDescriptorMode', 'condition_descriptor_mode', 'mode'])
    ).toUpperCase();
    const mode = (rawMode === 'SELECTION_ONLY' || rawMode === 'FREE_TEXT')
      ? rawMode
      : (values.length > 0 ? 'SELECTION_ONLY' : 'FREE_TEXT');

    const rawCardinality = descriptorText(
      firstDefined(constraint, ['cardinality', 'conditionDescriptorCardinality', 'condition_descriptor_cardinality'])
      ?? firstDefined(entry, ['conditionDescriptorCardinality', 'condition_descriptor_cardinality', 'cardinality'])
    ).toUpperCase();
    const cardinality = (rawCardinality === 'SINGLE' || rawCardinality === 'MULTI') ? rawCardinality : 'SINGLE';

    const rawUsage = firstDefined(constraint, ['usage', 'conditionDescriptorUsage', 'condition_descriptor_usage', 'required'])
      ?? firstDefined(entry, [
        'conditionDescriptorUsage',
        'condition_descriptor_usage',
        'conditionDescriptorRequired',
        'condition_descriptor_required',
        'usage',
        'required',
        'isRequired'
      ]);
    const parsedRequired = parseDescriptorRequiredFlag(rawUsage);
    const required = parsedRequired === null
      ? (mode === 'SELECTION_ONLY' && CARD_DESCRIPTOR_CONDITION_IDS.has(optionConditionId))
      : parsedRequired;

    const rawMaxLength = firstDefined(constraint, ['maxLength', 'max_length'])
      ?? firstDefined(entry, ['conditionDescriptorMaxLength', 'maxLength', 'max_length']);
    const parsedMaxLength = Number(rawMaxLength);
    const maxLength = Number.isFinite(parsedMaxLength) && parsedMaxLength > 0
      ? Math.min(Math.trunc(parsedMaxLength), MAX_DESCRIPTOR_TEXT_LENGTH)
      : 0;

    const name = descriptorText(firstDefined(entry, [
      'conditionDescriptorName',
      'condition_descriptor_name',
      'descriptorName',
      'name'
    ])) || id;

    seen.add(id);
    normalized.push({
      condition_descriptor_id: id,
      condition_descriptor_name: name,
      required,
      mode,
      cardinality,
      help_text: descriptorText(firstDefined(entry, [
        'conditionDescriptorHelpText',
        'condition_descriptor_help_text',
        'helpText',
        'help_text'
      ])),
      max_length: maxLength,
      values
    });
  }

  return normalized;
}

/**
 * Normalizes a Sell Metadata get_item_condition_policies response (or a single policy)
 * into the Outpost policy shape. Tolerates camelCase and snake_case raw keys.
 */
export function normalizeConditionPolicy(raw) {
  const source = Array.isArray(raw)
    ? (raw[0] || null)
    : (raw && typeof raw === 'object'
      ? (Array.isArray(raw.itemConditionPolicies)
        ? (raw.itemConditionPolicies[0] || null)
        : Array.isArray(raw.item_condition_policies)
          ? (raw.item_condition_policies[0] || null)
          : Array.isArray(raw.condition_policies)
            ? (raw.condition_policies[0] || null)
            : raw)
      : null);

  if (!source || typeof source !== 'object') return emptyConditionPolicy('');

  const categoryId = toConditionDigits(firstDefined(source, ['categoryId', 'category_id']));
  const requiredFlag = firstDefined(source, ['itemConditionRequired', 'item_condition_required']);
  const rawOptions = firstDefined(source, ['itemConditions', 'condition_options', 'item_condition_options']);
  const hasExplicitConditionList = Array.isArray(rawOptions) || (rawOptions && typeof rawOptions === 'object');
  const options = Array.isArray(rawOptions)
    ? rawOptions
    : (rawOptions && typeof rawOptions === 'object' ? Object.values(rawOptions) : []);

  const conditionOptions = [];
  const allowed = [];

  for (const option of options) {
    if (!option || typeof option !== 'object') continue;
    const conditionId = toConditionDigits(firstDefined(option, ['conditionId', 'condition_id']));
    const description = String(
      firstDefined(option, ['conditionDescription', 'condition_description', 'description', 'label']) || ''
    ).trim();
    if (!conditionId && !description) continue;

    const usage = String(
      firstDefined(option, ['usage', 'conditionUsage', 'condition_usage']) || 'OPTIONAL'
    ).trim().toUpperCase() || 'OPTIONAL';
    const helpText = String(
      firstDefined(option, ['conditionHelpText', 'helpText', 'help_text', 'condition_help_text']) || ''
    ).trim();
    const conditionDescriptors = normalizeConditionDescriptors(option, conditionId);
    const requiresDescriptors = hasDescriptorRequirement(option) || conditionDescriptors.length > 0;
    const inventoryCondition = (conditionId && INVENTORY_CONDITION_BY_ID[conditionId])
      || resolveInventoryConditionEnum(conditionId || null, description);

    conditionOptions.push({
      condition_id: conditionId,
      condition_description: description,
      inventory_condition: inventoryCondition,
      usage,
      help_text: helpText,
      requires_descriptors: requiresDescriptors,
      condition_descriptors: conditionDescriptors
    });
    if (!allowed.includes(inventoryCondition)) allowed.push(inventoryCondition);
  }

  if (conditionOptions.length === 0) {
    // A 200 response that explicitly lists zero itemConditions with itemConditionRequired false
    // means the category has no condition restriction (not a transient failure).
    const policyNotRequired = Boolean(hasExplicitConditionList) && (requiredFlag === false || requiredFlag === 'false');
    return emptyConditionPolicy(categoryId, policyNotRequired);
  }

  return {
    category_id: categoryId,
    item_condition_required: requiredFlag === true || requiredFlag === 'true',
    condition_options: conditionOptions,
    allowed_inventory_conditions: allowed,
    requires_descriptors: conditionOptions.some(o => o.requires_descriptors),
    policy_not_required: false,
    fallback: false
  };
}

/**
 * Fail-open policy check: a missing, fallback, or empty policy allows every condition so a
 * Metadata outage never blocks publishing.
 */
export function isInventoryConditionAllowed(policy, enumValue) {
  if (!policy) return true;
  if (policy.fallback === true) return true;
  const allowed = Array.isArray(policy.allowed_inventory_conditions)
    ? policy.allowed_inventory_conditions
    : [];
  if (allowed.length === 0) return true;
  const target = String(enumValue == null ? '' : enumValue).trim().toUpperCase();
  if (!target) return true;
  return allowed.includes(target);
}

export function pickAllowedConditionEnum(policy, preferred) {
  const pref = String(preferred == null ? '' : preferred).trim().toUpperCase();
  const allowed = Array.isArray(policy?.allowed_inventory_conditions)
    ? policy.allowed_inventory_conditions.map(v => String(v == null ? '' : v).trim().toUpperCase()).filter(Boolean)
    : [];
  if (allowed.length === 0) return pref || 'USED_GOOD';
  if (pref && allowed.includes(pref)) return pref;
  for (const candidate of PREFERRED_ENUM_ORDER) {
    if (allowed.includes(candidate)) return candidate;
  }
  return allowed[0] || pref || 'USED_GOOD';
}

/**
 * Builds the UI option list for a category policy. Labels are eBay's own conditionDescription
 * values (for example Graded, Ungraded, New other) so distinct eBay conditions never collapse
 * into one generic Outpost label (which previously mapped NEW_OTHER and LIKE_NEW to 'Like New').
 */
export function buildConditionPolicyOptions(policy) {
  const rawOptions = policy && Array.isArray(policy.condition_options) ? policy.condition_options : [];
  if (rawOptions.length === 0) return [];
  const seen = new Set();
  const mapped = [];
  for (const option of rawOptions) {
    if (!option || typeof option !== 'object') continue;
    const enumValue = String(option.inventory_condition || '').trim().toUpperCase();
    const description = String(option.condition_description || '').trim();
    const label = description || enumValue;
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const conditionId = String(option.condition_id || '').trim();
    mapped.push({
      value: label,
      label,
      inventory_condition: enumValue,
      condition_id: /^\d{1,14}$/.test(conditionId) ? conditionId : '',
      condition_description: description,
      requires_descriptors: Boolean(option.requires_descriptors),
      condition_descriptors: Array.isArray(option.condition_descriptors) ? option.condition_descriptors : []
    });
  }
  return mapped;
}

/**
 * Finds the descriptor value id that best matches one of the candidate texts. Exact
 * case-insensitive content match wins, then an id match, then a leading token prefix match
 * (for example '10' matching '10 GEM MT'). Returns '' when nothing matches.
 */
export function matchDescriptorValueId(values, candidates = []) {
  const list = Array.isArray(values) ? values : [];
  if (list.length === 0) return '';
  const texts = (Array.isArray(candidates) ? candidates : [candidates])
    .map(candidate => String(candidate == null ? '' : candidate).trim().toLowerCase())
    .filter(Boolean);
  if (texts.length === 0) return '';

  for (const text of texts) {
    const exact = list.find(value => String(value?.content ?? '').trim().toLowerCase() === text);
    if (exact?.id) return String(exact.id);
  }
  for (const text of texts) {
    const byId = list.find(value => String(value?.id ?? '').trim().toLowerCase() === text);
    if (byId?.id) return String(byId.id);
  }
  for (const text of texts) {
    const prefix = list.find(value => {
      const content = String(value?.content ?? '').trim().toLowerCase();
      return content.startsWith(`${text} `) || content.startsWith(`${text}(`) || content.startsWith(`${text}/`);
    });
    if (prefix?.id) return String(prefix.id);
  }
  return '';
}

const SPECIALIZED_CONDITION_LABELS = new Set(['graded', 'ungraded']);
const RAW_GRADE_LABEL_KEYS = new Set(['mint', 'near mint', 'like new', 'very good']);
const RAW_GRADE_ENUMS = new Set(['LIKE_NEW', 'USED_VERY_GOOD']);

/** True when an option needs condition descriptors or uses a specialized Grader-style label. */
function isStrictLabelOption(option) {
  if (!option || typeof option !== 'object') return false;
  if (option.requires_descriptors === true) return true;
  return SPECIALIZED_CONDITION_LABELS.has(String(option.label || '').trim().toLowerCase());
}

/**
 * Matches the current Outpost condition text against a category policy. Exact eBay condition
 * labels win first (for example 'Graded'). Descriptor-based or specialized options (Graded,
 * Ungraded) require that exact label and never accept a generic Outpost label through the
 * Inventory enum fallback, so 'Mint' is not silently treated as Graded (2750). Generic options
 * still allow enum matching (for example 'Good' -> USED_GOOD -> Used).
 */
export function matchConditionOption(policy, conditionText) {
  const options = buildConditionPolicyOptions(policy);
  if (options.length === 0) return null;
  const text = String(conditionText == null ? '' : conditionText).trim().toLowerCase();
  if (!text) return null;
  const byLabel = options.find(option => option.label.toLowerCase() === text);
  if (byLabel) return byLabel;
  const enumValue = resolveInventoryConditionEnum(null, conditionText);
  return options.find(option => option.inventory_condition === enumValue && !isStrictLabelOption(option)) || null;
}

/**
 * Returns the eBay condition label to apply for a one-click "Use {label}" action. Prefers the
 * current condition when allowed. Raw-card grade labels (Mint, Near Mint, Like New, Very Good)
 * suggest Ungraded when the policy has an Ungraded option, since Graded requires grader and
 * grade descriptors that a raw card cannot satisfy.
 */
export function pickAllowedConditionLabel(policy, conditionText) {
  const options = buildConditionPolicyOptions(policy);
  if (options.length === 0) return '';
  const matched = matchConditionOption(policy, conditionText);
  if (matched) return matched.label;
  const textKey = String(conditionText == null ? '' : conditionText).trim().toLowerCase();
  const resolvedEnum = resolveInventoryConditionEnum(null, conditionText);
  if (RAW_GRADE_LABEL_KEYS.has(textKey) || RAW_GRADE_ENUMS.has(resolvedEnum)) {
    const ungradedOption = options.find(option => option.label.trim().toLowerCase() === 'ungraded');
    if (ungradedOption) return ungradedOption.label;
  }
  const preferredEnum = pickAllowedConditionEnum(policy, resolvedEnum);
  const preferredOption = options.find(option => option.inventory_condition === preferredEnum && !isStrictLabelOption(option))
    || options.find(option => option.inventory_condition === preferredEnum);
  return (preferredOption || options[0]).label;
}


