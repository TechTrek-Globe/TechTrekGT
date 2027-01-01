# Outpost eBay Listing Board

Live-page verification board for Outpost eBay listings. Each item is numbered by the listing's
position on the store board and records read-only live-page flags to resolve on a later push.
Flags are observations only: no live eBay write originates from this doc.

Format: `Item <n>` heading, then identity, verified date, and one bullet per flag with the live
value and the expected value. Resolve flags in order when a flag depends on another.

## Item 28 - OP-261116-PG6L

- eBay listing: 336944967567
- Outpost item: item-443d07ef-8ac3-49d4-b077-b4a49cc291f5
- SKU: OP-261116-PG6L
- Verified: 2026-12-29 (read-only live page review, zero eBay writes)

### Flags

1. **Certification number mismatch (RESOLVED - no mismatch exists)**: Live re-verification on
   2026-12-31 (read-only D1, zero writes) shows eBay and Outpost agree on `CU30123`.
   `sync_reconcile_items` (`rec_12077afe-e3ea-4af5-adcf-d78cfa122dce`) records three-way
   `cert_number`: `outpost_value: CU30123`, `ebay_value: CU30123`, `outcome: no_changes`, with
   hash-equal sides; both `ebay_sync_snapshots` rows carry `CU30123` at aspect offset `76`. The
   string `CU30128` matches zero rows in `auction_items` (`attributes` or `cert_number`) and
   appears on neither side, so no user-visible `cert_mismatch` flag is expected for this listing.
   Preview
   hardening keeps it that way: cert reads resolve through the `ebayAspects` alias table and a push
   merge never overwrites the live certification aspect.
   - Live eBay cert aspect: `CU30123`
   - Outpost record: `CU30123`
2. **Aspect misspelling ("Hollagram")**: A live page aspect carries the misspelled value
   `Hollagram` (expected `Hologram`). Correct the aspect spelling on push once the certification
   wording is confirmed.
   - Live aspect value: `Hollagram`
   - Expected value: `Hologram`

### Follow-up

- Resolve flag 1 (cert identity) first, since the corrected flag 2 wording depends on the confirmed cert.
- Both flags are read-only observations; no live eBay write has been performed for this listing.
- Tracked on the Outpost item OP-261116-PG6L; the existing condition conflict (`Excellent` vs eBay blank)
  is handled separately by the Reconcile attention row.
