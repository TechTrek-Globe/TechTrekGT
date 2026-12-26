/**
 * Combined Pristine Auction + Gemini Vision Photo Extraction Merger.
 * Merges structured Pristine lot metadata with visual photo observations
 * without clobbering higher-confidence values.
 */
import { normalizeExtractedItemPayload } from '../../functions/utils/extractionNormalizer.js';
import { cleanBrandValue } from './ebayTemplate.js';

/** Fields where Pristine lot metadata is higher confidence than photo inference. */
const PRISTINE_PRIORITY_KEYS = new Set([
  'source_vendor',
  'source_lot_ref',
  'source_url',
  'cert_number',
  'authenticator',
  'auth_type',
  'cert_verification_url',
  'athlete',
  'athlete_person',
  'team_or_band',
  'sport_genre',
  'image_url'
]);

/** Fields where visual inspection from dropped photos is higher confidence. */
const VISION_PRIORITY_KEYS = new Set([
  'ink_color',
  'signature_location',
  'signed_surface',
  'color',
  'colorway',
  'jersey_style',
  'jersey_number',
  'brand',
  'model',
  'upc',
  'size',
  'framing_status',
  'frame_dimensions',
  'photo_finish',
  'guitar_type',
  'instrument_finish',
  'equipment_model',
  'item_condition',
  'condition',
  'condition_notes',
  'condition_header',
  'condition_subheader',
  'inscription',
  'dimensions',
  'compatibility',
  'included_in_sale',
  'card_year',
  'card_set',
  'card_number',
  'parallel_serial',
  'card_grade',
  'auto_grade'
]);

const BOOLEAN_KEYS = new Set([
  'is_wearable',
  'is_custom_jersey',
  'is_pickguard_guitar',
  'case_included',
  'media_included',
  'is_signed_detected'
]);

function hasValue(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (typeof val === 'boolean') return val === true;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return true;
}

/**
 * Merges optional Pristine payload and optional Vision payload into a single
 * normalized extraction payload plus per-field provenance map.
 *
 * @param {object|null} pristineRaw
 * @param {object|null} visionRaw
 * @returns {{ merged: object|null, fieldSources: Record<string, 'pristine'|'vision'|'merged'> }}
 */
export function mergeExtractionSources(pristineRaw, visionRaw) {
  if (!pristineRaw && !visionRaw) {
    return { merged: null, fieldSources: {} };
  }
  const p = pristineRaw ? normalizeExtractedItemPayload(pristineRaw) : null;
  const v = visionRaw ? normalizeExtractedItemPayload(visionRaw) : null;

  if (p && !v) {
    const fieldSources = {};
    for (const [k, val] of Object.entries(p)) {
      if (hasValue(val)) fieldSources[k] = 'pristine';
    }
    return { merged: p, fieldSources };
  }
  if (v && !p) {
    const fieldSources = {};
    for (const [k, val] of Object.entries(v)) {
      if (hasValue(val)) fieldSources[k] = 'vision';
    }
    return { merged: v, fieldSources };
  }

  const combined = {};
  const fieldSources = {};
  const allKeys = new Set([...Object.keys(p), ...Object.keys(v)]);

  for (const key of allKeys) {
    if (key === 'specs' || key === 'features' || key === 'image_urls' || key === 'confidence_notes') {
      continue;
    }

    const pv = p[key];
    const vv = v[key];
    const pHas = hasValue(pv);
    const vHas = hasValue(vv);

    if (BOOLEAN_KEYS.has(key)) {
      combined[key] = Boolean(pv || vv);
      if (combined[key]) {
        fieldSources[key] = pv && vv ? 'merged' : (pv ? 'pristine' : 'vision');
      }
      continue;
    }

    if (key === 'title' || key === 'item_name') {
      // Prefer Pristine title when richer (Smart Paste), else Vision title if longer/cleaner
      if (pHas && vHas) {
        const usePristine = String(pv).length >= String(vv).length;
        combined[key] = usePristine ? pv : vv;
        fieldSources[key] = usePristine ? 'pristine' : 'vision';
      } else if (pHas) {
        combined[key] = pv;
        fieldSources[key] = 'pristine';
      } else if (vHas) {
        combined[key] = vv;
        fieldSources[key] = 'vision';
      } else {
        combined[key] = '';
      }
      continue;
    }

    if (PRISTINE_PRIORITY_KEYS.has(key)) {
      if (pHas) {
        combined[key] = pv;
        fieldSources[key] = 'pristine';
      } else if (vHas) {
        combined[key] = vv;
        fieldSources[key] = 'vision';
      } else {
        combined[key] = '';
      }
    } else if (VISION_PRIORITY_KEYS.has(key)) {
      if (vHas) {
        combined[key] = vv;
        fieldSources[key] = 'vision';
      } else if (pHas) {
        combined[key] = pv;
        fieldSources[key] = 'pristine';
      } else {
        combined[key] = '';
      }
    } else {
      // Default: Pristine if present (e.g. category/item_type from lot), else Vision
      if (pHas) {
        combined[key] = pv;
        fieldSources[key] = 'pristine';
      } else if (vHas) {
        combined[key] = vv;
        fieldSources[key] = 'vision';
      } else {
        combined[key] = '';
      }
    }
  }

  // Additive union for specs (Pristine keys preserved, Vision adds missing keys)
  combined.specs = { ...(v.specs || {}), ...(p.specs || {}) };
  if (Object.keys(combined.specs).length > 0) {
    fieldSources.specs = Object.keys(p.specs || {}).length && Object.keys(v.specs || {}).length
      ? 'merged'
      : (Object.keys(p.specs || {}).length ? 'pristine' : 'vision');
  }

  // Additive union for features (deduplicated)
  combined.features = Array.from(new Set([...(p.features || []), ...(v.features || [])])).slice(0, 8);
  if (combined.features.length > 0) {
    fieldSources.features = (p.features?.length && v.features?.length)
      ? 'merged'
      : (p.features?.length ? 'pristine' : 'vision');
  }

  // Additive union for image_urls (Pristine high-res URLs first)
  combined.image_urls = Array.from(new Set([...(p.image_urls || []), ...(v.image_urls || [])]));
  if (combined.image_urls.length > 0) {
    combined.image_url = combined.image_urls[0];
    fieldSources.image_urls = (p.image_urls?.length && v.image_urls?.length)
      ? 'merged'
      : (p.image_urls?.length ? 'pristine' : 'vision');
  }

  combined.confidence_notes = [p.confidence_notes, v.confidence_notes].filter(Boolean).join(' | ');

  const normalized = normalizeExtractedItemPayload(combined);
  normalized.brand = cleanBrandValue(normalized.brand);
  if (v.field_confidence || p.field_confidence) {
    normalized.field_confidence = { ...(p.field_confidence || {}), ...(v.field_confidence || {}) };
  }
  if (v.photo_evidence || p.photo_evidence) {
    normalized.photo_evidence = { ...(p.photo_evidence || {}), ...(v.photo_evidence || {}) };
  }
  if (v.coverage || p.coverage) {
    normalized.coverage = v.coverage || p.coverage;
  }
  if (v.cert_fill_blocked !== undefined) {
    normalized.cert_fill_blocked = Boolean(v.cert_fill_blocked);
  }
  if (v.model_output_hash || p.model_output_hash) {
    normalized.model_output_hash = v.model_output_hash || p.model_output_hash;
  }
  const mergedWarnings = [
    ...(Array.isArray(p.semantic_warnings) ? p.semantic_warnings : []),
    ...(Array.isArray(v.semantic_warnings) ? v.semantic_warnings : [])
  ];
  if (mergedWarnings.length > 0) normalized.semantic_warnings = mergedWarnings;
  return { merged: normalized, fieldSources };
}
