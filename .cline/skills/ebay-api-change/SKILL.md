---
name: ebay-api-change
description: Use for any eBay Sell API work in Outpost - listings, offers, orders, fulfillment, marketing, taxonomy, OAuth scopes, sync, revise, reconcile, or attention queue changes that touch eBay data.
---

# eBay API Changes (Outpost)

## Read first
- `outpost/docs/03_features.md` before any eBay code change. It is the contract.
- The target app's `docs/04_state.md` for current sync model and known gaps.

## Hard rules
- Sync direction is always explicit. Named operations only: Pull from eBay, Push to eBay, Publish, Reconcile. Never a bare "Sync" that hides direction.
- Pulls never overwrite Outpost-owned fields: floor (min_sell_price), cost, target net, notes, storage. If a pull path writes any of these, that is a bug to fix, not a feature.
- Preview first, always. Live writes require a dry run or sync-preview, a field-level diff, and the preview_token from that preview. Stale token returns 409 with a fresh preview; never force past it.
- Every applied change writes an append-only sync_audit record with actor resolved from auth, never from the request body. Attribute edits must audit too.
- Undo must detect drift and return 409 UNDO_CONFLICT instead of overwriting newer state.
- Idempotency: same key plus same payload is a no-op success; same key plus different payload is 409.
- Respect Cloudflare's subrequest limit. Batch eBay fetches, count subrequests, and never swallow fetch errors silently. A stripped fallback baseline once made Reconcile report false no_changes.
- OAuth: check scopes before assuming a write is permitted. sell.fulfillment is readonly until expanded consent is granted. Refresh token expiry is a reportable fact, not a surprise.
- Legacy Trading APIs (GetOrders, GetItemTransaction, CompleteSale, AddOrder, SendInvoice) shut down June 30, 2027. New work uses modern REST replacements only.
- Never let a listing promise what is not in hand or not verified: no COA card claim for hologram-only items, no exact-photos claim on stock shots, disclose presale plainly.
- Sold items are marked Sold, never deleted.

## Verify
- Dry run first, inspect the diff, then the exact authorized live write, then read back and confirm.
- Restore any test edits exactly and prove the restore with a read.
- Report pass, fail, partial, and not-verified separately, with observed values.
