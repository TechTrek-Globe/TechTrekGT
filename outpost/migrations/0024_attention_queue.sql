-- Migration 0024: Unified Attention Queue (attention_items) and Detection Run Telemetry (detection_runs).
-- Additive only. Zero existing tables or columns modified or dropped.
-- Rollback: DROP TABLE IF EXISTS attention_items; DROP TABLE IF EXISTS detection_runs;

CREATE TABLE IF NOT EXISTS attention_items (
  id                  TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  rule                TEXT NOT NULL
                        CHECK(
                          length(rule) > 0
                          AND substr(rule, 1, 1) GLOB '[a-z]'
                          AND rule NOT GLOB '*[^a-z0-9_]*'
                        ),
  severity            TEXT NOT NULL
                        CHECK(severity IN ('critical', 'warning', 'info')),
  fingerprint         TEXT NOT NULL,
  item_id             TEXT,
  title               TEXT NOT NULL,
  evidence_json       TEXT NOT NULL DEFAULT '{}',
  status              TEXT NOT NULL DEFAULT 'open'
                        CHECK(status IN ('open', 'snoozed', 'dismissed', 'resolved')),
  first_seen_at       TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at        TEXT NOT NULL DEFAULT (datetime('now')),
  occurrence_count    INTEGER NOT NULL DEFAULT 1,
  snoozed_until       TEXT,
  dismissed_reason    TEXT,
  dismissed_by        TEXT
                        CHECK(dismissed_by IS NULL OR dismissed_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  resolved_at         TEXT,
  resolution_evidence TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_status_sev
  ON attention_items(user_id, status, severity, first_seen_at ASC);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_rule_status
  ON attention_items(user_id, rule, status);

CREATE INDEX IF NOT EXISTS idx_attention_items_user_item
  ON attention_items(user_id, item_id)
  WHERE item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_attention_items_snoozed_until
  ON attention_items(user_id, snoozed_until)
  WHERE status = 'snoozed' AND snoozed_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS detection_runs (
  run_id              TEXT PRIMARY KEY,
  user_id             TEXT NOT NULL,
  trigger             TEXT NOT NULL
                        CHECK(trigger IN ('nightly', 'manual', 'post_pull')),
  started_at          TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at        TEXT,
  rules_evaluated     INTEGER NOT NULL DEFAULT 0,
  items_opened        INTEGER NOT NULL DEFAULT 0,
  items_updated       INTEGER NOT NULL DEFAULT 0,
  items_auto_resolved INTEGER NOT NULL DEFAULT 0,
  errors_json         TEXT NOT NULL DEFAULT '[]',
  subrequest_count    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_detection_runs_user_started
  ON detection_runs(user_id, started_at DESC);
