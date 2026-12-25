# Outpost Agent Failures Log

One-line root-cause entries for invariants that slipped and were corrected.

- 2026-12-25 | Tranche 1 #1 | Condition synonyms relied on catch-all fallback instead of explicit mappings, `buildPullPreview`/`sync-apply` used raw `valuesEqual` instead of normalized snapshot equality, `ebayRestGetJson` lacked 429/503 retries, `fetchCanonicalInventorySnapshots` did not sort SKUs/offers deterministically, and `reconcile-inventory` omitted legacy fallback candidates and queue-to-modal parity routing.
- 2026-12-25 | Tranche 1 #2 | `SyncDiffModal` rendered a static server `confirm_summary` frozen at default selection (`0 selected`) and `buildPushPreview` set `no_changes` from `selected_fields_default.length` instead of `changed_fields.length`.
- 2026-12-25 | Tranche 1 #3 | Comp outlier filtering only ran at `n >= 5` (leaving 2-4 comp sets exposed to extreme outliers like `$8,585.85`) and Apply actions lacked shared floor and negative-margin hard blocks across UI and `POST /api/comps`.
- 2026-12-25 | Tranche 1 #4 | `AttentionView` opened `ReconcileQueueModal` without passing the cited `run_id` or `item_id`, `GET /api/ebay/reconcile-runs/latest` ignored `?run_id=`, and clean Reconcile runs did not trigger a `d1_only` Attention refresh.
- 2026-12-25 | Tranche 1 #9 | `FinanceSyncModal` kept Push enabled with a `Live D1 Bridge` badge while unconfigured (and `POST /api/sync/finance` returned HTTP 200), `SettingsView` exposed a plaintext VScout unlock password, `PUT /api/sync/settings` lacked upper-bound validation (allowing `5000`) and used `INSERT OR REPLACE`, and `MARKETPLACE_ACCOUNT_DELETION` webhook bursts lacked structured logging and anomaly alerting.
