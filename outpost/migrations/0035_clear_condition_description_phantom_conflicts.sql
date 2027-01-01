-- Migration 0035: Clear stale condition_description phantom reconcile conflicts with audit.
--
-- A reconcile item whose ONLY conflict field is condition_description (known eBay non-persistence)
-- is a phantom conflict: it can never be resolved by Pull or Push. This migration:
--   1. Appends one sync_audit row per cleared item (operation phantom_conflict_cleared).
--   2. Reclassifies the item outcome to no_changes and empties conflict_fields.
--   3. Decrements the parent run conflict_count and increments no_changes_count.
--   4. Resolves the open reconcile_conflict_or_error attention card that referenced it.
--
-- D1-safe: additive UPDATE/INSERT only, no explicit BEGIN/COMMIT, idempotent (no rows match on re-run).

INSERT INTO sync_audit (
  id, operation_id, phase, user_id, item_id, sku_snapshot, title_snapshot,
  actor, operation, direction, route, result, changes_json, notes, created_at
)
SELECT
  'aud_phantom_' || ri.id,
  'op_phantom_' || ri.run_id,
  'single',
  ri.user_id,
  ri.item_id,
  ri.sku_snapshot,
  ri.title_snapshot,
  'system_job',
  'phantom_conflict_cleared',
  'local_only',
  'migration:0035',
  'applied',
  json_object(
    'action', 'phantom_conflict_cleared',
    'run_id', ri.run_id,
    'reconcile_item_id', ri.id,
    'sku', ri.sku_snapshot,
    'cleared_field', 'condition_description',
    'previous_outcome', ri.outcome,
    'new_outcome', 'no_changes',
    'reason', 'condition_description_known_non_persistence'
  ),
  'Cleared condition_description known non-persistence phantom conflict',
  datetime('now')
FROM sync_reconcile_items ri
WHERE ri.outcome = 'conflict'
  AND TRIM(COALESCE(json_extract(ri.diff_json, '$.field_summary.conflict_fields'), '')) = '["condition_description"]';

UPDATE sync_reconcile_items
SET outcome = 'no_changes',
    diff_json = json_set(
      diff_json,
      '$.outcome', 'no_changes',
      '$.field_summary.conflict_fields', json('[]'),
      '$.phantom_conflict_cleared', json('true'),
      '$.phantom_conflict_cleared_field', 'condition_description'
    ),
    updated_at = datetime('now')
WHERE outcome = 'conflict'
  AND TRIM(COALESCE(json_extract(diff_json, '$.field_summary.conflict_fields'), '')) = '["condition_description"]';

UPDATE sync_reconcile_runs
SET conflict_count = MAX(0, conflict_count - (
      SELECT COUNT(*) FROM sync_reconcile_items ri
      WHERE ri.run_id = sync_reconcile_runs.id
        AND json_extract(ri.diff_json, '$.phantom_conflict_cleared') = 1
    )),
    no_changes_count = no_changes_count + (
      SELECT COUNT(*) FROM sync_reconcile_items ri
      WHERE ri.run_id = sync_reconcile_runs.id
        AND json_extract(ri.diff_json, '$.phantom_conflict_cleared') = 1
    ),
    updated_at = datetime('now')
WHERE id IN (
  SELECT ri.run_id FROM sync_reconcile_items ri
  WHERE json_extract(ri.diff_json, '$.phantom_conflict_cleared') = 1
);

UPDATE attention_items
SET status = 'resolved',
    resolved_at = datetime('now'),
    resolution_evidence = json_object(
      'cleared_reason', 'phantom_conflict_cleared',
      'cleared_by', 'migration:0035',
      'note', 'condition_description known non-persistence is excluded from conflict detection'
    ),
    updated_at = datetime('now')
WHERE rule = 'reconcile_conflict_or_error'
  AND status = 'open'
  AND COALESCE(evidence_json, '') LIKE '%condition_description%'
  AND EXISTS (
    SELECT 1 FROM sync_reconcile_items ri
    WHERE json_extract(ri.diff_json, '$.phantom_conflict_cleared') = 1
  );
