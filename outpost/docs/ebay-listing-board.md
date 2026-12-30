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

1. **Certification number mismatch (CU30123 vs CU30128)**: The live eBay page title/cert shows
   `CU30123`, while Outpost records `CU30128`. Confirm the certification number against the
   physical hologram before any push, then correct the Outpost record or the live listing so both
   agree.
   - Live page title/cert: `CU30123`
   - Outpost records: `CU30128`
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
