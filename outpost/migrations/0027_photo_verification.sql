-- ============================================================
-- MIGRATION 0027: PHOTO VERIFICATION (Rec #5)
-- Additive only. Does not alter existing tables or auction_item_images.
-- ============================================================
CREATE TABLE IF NOT EXISTS item_photo_verifications (
  id                       TEXT PRIMARY KEY,
  user_id                  TEXT NOT NULL,
  item_id                  TEXT NOT NULL,
  -- Technical URL health state
  health_status            TEXT NOT NULL DEFAULT 'unchecked'
                             CHECK(health_status IN ('unchecked', 'ok', 'warning', 'broken', 'blocked', 'error')),
  total_urls_checked       INTEGER NOT NULL DEFAULT 0,
  healthy_url_count        INTEGER NOT NULL DEFAULT 0,
  broken_url_count         INTEGER NOT NULL DEFAULT 0,
  blocked_url_count        INTEGER NOT NULL DEFAULT 0,
  low_res_url_count        INTEGER NOT NULL DEFAULT 0,
  url_results_json         TEXT NOT NULL DEFAULT '[]',
  -- Cross-SKU duplicate primary photo snapshot
  primary_photo_identity   TEXT,
  -- Outpost vs eBay snapshot parity state
  parity_status            TEXT NOT NULL DEFAULT 'unknown'
                             CHECK(parity_status IN ('unknown', 'matched', 'cover_mismatch', 'count_mismatch', 'set_mismatch', 'outpost_primary_only')),
  outpost_photo_count      INTEGER NOT NULL DEFAULT 0,
  ebay_photo_count         INTEGER NOT NULL DEFAULT 0,
  parity_detail_json       TEXT NOT NULL DEFAULT '{}',
  -- Human-in-the-loop memorabilia / hologram visual review
  visual_status            TEXT NOT NULL DEFAULT 'unverified'
                             CHECK(visual_status IN ('unverified', 'verified', 'mismatch_flagged', 'not_applicable')),
  checklist_json           TEXT NOT NULL DEFAULT '{}',
  observed_cert_number     TEXT,
  review_notes             TEXT,
  -- Audit & timing metadata
  health_subrequest_count  INTEGER NOT NULL DEFAULT 0,
  health_checked_at        TEXT,
  health_checked_by        TEXT
                             CHECK(health_checked_by IS NULL OR health_checked_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  visual_reviewed_at       TEXT,
  visual_reviewed_by       TEXT
                             CHECK(visual_reviewed_by IS NULL OR visual_reviewed_by IN ('jon_ui', 'muse_api', 'system_job', 'ebay_webhook')),
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, item_id),
  FOREIGN KEY (item_id) REFERENCES auction_items(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_health
  ON item_photo_verifications(user_id, health_status, broken_url_count DESC);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_visual
  ON item_photo_verifications(user_id, visual_status);

CREATE INDEX IF NOT EXISTS idx_photo_verif_user_checked
  ON item_photo_verifications(user_id, health_checked_at ASC);
