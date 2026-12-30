/**
 * Pure ESM helpers for SyncDiffModal preview_token synchronization,
 * proposed_payload comparison, and 1-retry stale-preview recovery.
 */
import {
  canonicalizeJson,
  canonicalizeSyncFieldName,
  canonicalizeSelectedFields,
  normalizeCompareValue
} from '../../functions/utils/syncModel.js';

export const STALE_PUSH_CHANGED_NOTICE =
  'Item updated while preview was open: review the refreshed changes and click Push again';
export const STALE_PULL_CHANGED_NOTICE =
  'Item updated while preview was open: review the refreshed changes and click Pull again';

const PUSH_PATCH_ALLOWED_FIELDS = new Set([
  'title',
  'subtitle',
  'description',
  'condition',
  'condition_description',
  'aspects',
  'current_list_price',
  'quantity',
  'image_urls'
]);

function normalizeAspectsForComparison(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const sortedKeys = Object.keys(raw).sort((a, b) => a.trim().localeCompare(b.trim()));
  for (const rawKey of sortedKeys) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    const rawList = Array.isArray(raw[rawKey]) ? raw[rawKey] : [raw[rawKey]];
    const seen = new Set();
    for (const entry of rawList) {
      if (entry === null || entry === undefined) continue;
      const clean = String(entry).trim();
      if (clean) seen.add(clean);
    }
    const vals = Array.from(seen).sort((a, b) => a.localeCompare(b));
    if (vals.length > 0) out[key] = vals;
  }
  return out;
}

function normalizeFieldValueForComparison(field, value) {
  const canon = canonicalizeSyncFieldName(field);
  if (canon === 'aspects') {
    return normalizeAspectsForComparison(value);
  }
  if (canon === 'image_urls') {
    if (!Array.isArray(value)) return [];
    return Array.from(new Set(value.map(v => String(v || '').trim()).filter(Boolean)));
  }
  if (canon === 'current_list_price') {
    const num = Number(value);
    return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
  }
  if (canon === 'quantity') {
    const num = Number(value);
    return Number.isFinite(num) ? Math.trunc(num) : null;
  }
  if (canon === 'description') {
    return value === null || value === undefined ? '' : String(value);
  }
  return normalizeCompareValue(value);
}

/**
 * Resolves the explicit push patch strictly scoped to `selectedFields`.
 * Returns `undefined` for pull operations or when no patch values apply.
 */
export function buildPatchForSelection(preview, selectedFields, pushPatch = null, isPull = false) {
  if (isPull) return undefined;
  const selected = canonicalizeSelectedFields(selectedFields) || [];
  if (selected.length === 0) return undefined;
  const selectedSet = new Set(selected);

  if (pushPatch && typeof pushPatch === 'object' && !Array.isArray(pushPatch)) {
    const filtered = {};
    for (const [rawKey, val] of Object.entries(pushPatch)) {
      if (val === undefined) continue;
      if (rawKey === 'description_replace') {
        if (selectedSet.has('description')) filtered.description_replace = val;
        continue;
      }
      const canon = canonicalizeSyncFieldName(rawKey);
      if (selectedSet.has(canon) && PUSH_PATCH_ALLOWED_FIELDS.has(canon)) {
        filtered[canon] = val;
      }
    }
    if (Object.keys(filtered).length > 0) return filtered;
  }

  const changedFields = Array.isArray(preview?.changed_fields) ? preview.changed_fields : [];
  const next = {};
  for (const f of changedFields) {
    const canon = canonicalizeSyncFieldName(f?.field);
    if (!selectedSet.has(canon) || !PUSH_PATCH_ALLOWED_FIELDS.has(canon)) continue;
    if (canon === 'aspects') {
      const asp = f.outpost_value && typeof f.outpost_value === 'object' ? f.outpost_value : null;
      if (asp) next.aspects = asp;
    } else if (f.proposed_value !== null && f.proposed_value !== undefined) {
      next[canon] = f.proposed_value;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Returns true if an explicit push patch contains keys that do not match the
 * preview's selected field set (meaning preview_token was hashed over extra fields).
 */
export function doesPushPatchDifferFromSelection(pushPatch, selectedFields) {
  if (!pushPatch || typeof pushPatch !== 'object' || Array.isArray(pushPatch)) return false;
  const patchKeys = new Set();
  for (const [rawKey, val] of Object.entries(pushPatch)) {
    if (val === undefined) continue;
    const canon = rawKey === 'description_replace' ? 'description' : canonicalizeSyncFieldName(rawKey);
    if (PUSH_PATCH_ALLOWED_FIELDS.has(canon)) patchKeys.add(canon);
  }
  const selKeys = new Set(canonicalizeSelectedFields(selectedFields) || []);
  if (patchKeys.size !== selKeys.size) return true;
  for (const k of patchKeys) {
    if (!selKeys.has(k)) return true;
  }
  return false;
}

/**
 * Extracts a canonical snapshot of proposed outbound values strictly for `selectedFields`.
 */
export function buildPayloadSnapshotForSelection(preview, selectedFields, direction = 'push') {
  const selected = canonicalizeSelectedFields(selectedFields) || [];
  const changedFields = Array.isArray(preview?.changed_fields) ? preview.changed_fields : [];
  const byField = new Map();
  for (const entry of changedFields) {
    const canon = canonicalizeSyncFieldName(entry?.field);
    if (canon) byField.set(canon, entry);
  }
  const proposedPatch = (preview?.proposed_patch && typeof preview.proposed_patch === 'object')
    ? preview.proposed_patch
    : {};

  const snapshot = {};
  for (const field of selected) {
    const entry = byField.get(field);
    if (!entry) {
      snapshot[field] = { __present: false };
      continue;
    }
    const rawVal = direction === 'push'
      ? (Object.prototype.hasOwnProperty.call(proposedPatch, field) && proposedPatch[field] !== undefined
        ? proposedPatch[field]
        : (entry.proposed_value !== undefined ? entry.proposed_value : entry.outpost_value))
      : (entry.proposed_value !== undefined ? entry.proposed_value : entry.ebay_value);

    snapshot[field] = {
      __present: true,
      value: normalizeFieldValueForComparison(field, rawVal)
    };
  }
  return snapshot;
}

/**
 * Compares two previews' proposed payloads strictly for the user's selectedFields.
 */
export function areProposedPayloadsEqualForSelection(prevPreview, nextPreview, selectedFields, direction = 'push') {
  const selected = canonicalizeSelectedFields(selectedFields) || [];
  if (selected.length === 0) return false;
  const prevSnap = buildPayloadSnapshotForSelection(prevPreview, selected, direction);
  const nextSnap = buildPayloadSnapshotForSelection(nextPreview, selected, direction);
  for (const field of selected) {
    if (!prevSnap[field]?.__present || !nextSnap[field]?.__present) return false;
  }
  return canonicalizeJson(prevSnap) === canonicalizeJson(nextSnap);
}

/**
 * Detects a `mismatch: proposed_payload` error from sync-apply.
 */
export function isProposedPayloadMismatchError(err) {
  if (!err) return false;
  if (err.mismatch_component === 'proposed_payload') return true;
  const msg = String(err.message || '');
  return /mismatch:\s*proposed_payload/i.test(msg) || /proposed payload changed since preview/i.test(msg);
}

/**
 * Detects a stale/mismatched preview error eligible for smart refresh/recovery.
 */
export function isRecoverablePreviewMismatchError(err) {
  if (!err) return false;
  if (isProposedPayloadMismatchError(err)) return true;
  if (err.code === 'PREVIEW_TOKEN_MISMATCH' || err.code === 'STALE_PREVIEW') return true;
  return err.status === 409 && Boolean(err.fresh_preview);
}

/**
 * Executes sync-apply with at most `maxRetries` (default 1) automatic preview refresh
 * and retry when the server rejects a stale preview_token or proposed_payload mismatch.
 */
export async function executeApplyWithAutoRecovery({
  itemId,
  direction = 'push',
  preview,
  selectedFields,
  pushPatch = null,
  idempotencyKey = '',
  makeIdempotencyKey,
  previewFn,
  applyFn,
  onPreviewRefreshed,
  onStaleDiffChanged,
  maxRetries = 1
}) {
  const isPull = direction === 'pull';
  const normalizedSelected = canonicalizeSelectedFields(selectedFields) || [];
  const staleNotice = isPull ? STALE_PULL_CHANGED_NOTICE : STALE_PUSH_CHANGED_NOTICE;

  const currentPatch = buildPatchForSelection(preview, normalizedSelected, pushPatch, isPull);
  const currentApplyPatch = currentPatch || (!isPull && preview?.proposed_patch ? preview.proposed_patch : undefined);

  let retryCount = 0;
  let activePreview = preview;
  let activeIdemKey = idempotencyKey;

  while (true) {
    try {
      const res = await applyFn({
        item_id: itemId,
        direction,
        preview_token: activePreview.preview_token,
        selected_fields: normalizedSelected,
        idempotency_key: activeIdemKey,
        ...(currentApplyPatch && retryCount === 0 ? { patch: currentApplyPatch } : {}),
        ...(retryCount > 0 ? (() => {
          const retryPatch = buildPatchForSelection(activePreview, normalizedSelected, pushPatch, isPull);
          return retryPatch ? { patch: retryPatch } : {};
        })() : {})
      });
      return {
        status: 'applied',
        response: res,
        retried: retryCount > 0,
        retryCount,
        preview: activePreview
      };
    } catch (err) {
      if (!isRecoverablePreviewMismatchError(err)) {
        throw err;
      }

      if (retryCount >= maxRetries) {
        const latestPreview = err?.fresh_preview || activePreview;
        const validNames = new Set((latestPreview?.changed_fields || []).map(f => f.field));
        const nextSelected = normalizedSelected.filter(f => validNames.has(f));
        onStaleDiffChanged?.(latestPreview, nextSelected, staleNotice);
        return {
          status: 'retry_exhausted',
          error: err,
          retried: true,
          retryCount,
          preview: latestPreview,
          nextSelected,
          notice: staleNotice
        };
      }

      const patchForRefresh = buildPatchForSelection(activePreview, normalizedSelected, pushPatch, isPull);
      const refreshed = await previewFn({
        item_id: itemId,
        direction,
        selected_fields: normalizedSelected,
        ...(patchForRefresh ? { patch: patchForRefresh } : {})
      });

      const isIdentical = areProposedPayloadsEqualForSelection(
        activePreview,
        refreshed,
        normalizedSelected,
        direction
      );

      if (isIdentical && refreshed?.preview_token) {
        retryCount += 1;
        activePreview = refreshed;
        activeIdemKey = typeof makeIdempotencyKey === 'function'
          ? makeIdempotencyKey(isPull ? 'pull' : 'push')
          : activeIdemKey;
        onPreviewRefreshed?.(refreshed, normalizedSelected);
        continue;
      }

      const validNames = new Set((refreshed?.changed_fields || []).map(f => f.field));
      const nextSelected = normalizedSelected.filter(f => validNames.has(f));
      onStaleDiffChanged?.(refreshed, nextSelected, staleNotice);
      return {
        status: 'diff_changed',
        preview: refreshed,
        nextSelected,
        notice: staleNotice,
        retried: false,
        retryCount
      };
    }
  }
}
