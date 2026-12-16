# Plan: Fix Pristine Auction Invoice Discount Adjustment Import

## 1. Problem Statement & Root Cause Diagnosis

Importing Pristine Auction PDF invoices that contain negative promo/referral adjustment rows and an `Adjustment Total` line (such as Invoice `#4824988`: Final Price `$18.46`, Shipping & Processing `$4.11`, Tax `$1.80`, ADJUSTMENTS row `"Armyatc22 Fan" -$20.00`, `Adjustment Total -$20.00`, `Grand Total $4.37`) currently drops the `-$20.00` discount and overstates both invoice net total and item landed cost basis (`$24.37` instead of `$4.37`).

End-to-end inspection of the import pipeline identified five concrete defects:

1. **PDF Parser Unsigned Regex & Dropped Adjustment Rows (`outpost/src/utils/pdfInvoiceParser.js`)**:
   - Line 253 matches `\(?\$?([0-9,]+\.\d{2})\)?`, omitting leading minus signs (`-$20.00`, `$-20.00`, `- $20.00`). Negative amounts are read as positive.
   - Lines 177-181 match `/adjustments|.../i` and unconditionally `continue`, skipping any line containing `adjustments` even if it carries a currency total (e.g., `Adjustments Total -$20.00`).
   - Lines 256-266 only recognize discount lines containing `discount|promo|credit|coupon|voucher|rebate`. Named promo/referral/fan rows inside the `ADJUSTMENTS` section (like `Armyatc22 Fan -$20.00`) do not match any branch and are dropped.
   - Line 264 matches `Adjustment Total -$20.00` under `/total|amount\s*paid|grand\s*total/i`, writing `20.00` into `adjustments.total`, which is later overwritten by `Grand Total $4.37`, leaving `adjustments.discount = 0`.
   - Multiple discount rows overwrite `adjustments.discount = Math.abs(val)` instead of accumulating.
   - Item proration (lines 330-334) uses naive per-item `round2(weight * ...)` instead of Hamilton largest-remainder cent distribution (`reprorateBatch` / `distributeCents`), and does not guard against negative `true_total_cost` when a discount exceeds `base_total + shipping + tax`.

2. **Batch Import Drops Proration Columns & Zero Landed Cost (`outpost/functions/api/import/batch.js`)**:
   - Line 174 hardcodes `1, 0, 0, 0` for `proration_weight, prorated_discount, prorated_shipping, prorated_tax` on `INSERT INTO auction_items`, discarding every prorated discount, shipping, and tax value computed by the PDF or spreadsheet parser.
   - Line 153 uses `const tc = Number(it.true_total_cost || bt)`, which replaces a valid `$0.00` landed cost (when a promo covers 100% of an invoice) with the full undiscounted `item_base_total`.
   - `ON CONFLICT(id) DO UPDATE` omits `item_base_total`, `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, `min_sell_price`, and `suggested_list_price`.
   - Re-importing the same `invoice_ref` under `strategy: 'append'` creates duplicate `auction_invoices` and `auction_items` rows because `pdfInvoiceParser.js` generates fresh random UUIDs on every parse.

3. **Proration Floor Clamping (`outpost/functions/utils/auction.js`)**:
   - `computeItemProration` and `reprorateBatch` do not clamp `true_total_cost` at `>= 0`. If a discount exceeds `base_total + shipping + tax` (for example, a `$20.00` promo on a `$17.31` invoice), `true_total_cost` becomes negative, which fails `validatePayload` in `batch.js`.

4. **Spreadsheet Discount Normalization (`outpost/src/utils/spreadsheetParser.js`)**:
   - Negative discount values (e.g. `-$20.00` or `($20.00)`) remain negative via `parseCleanNumber`, causing `invDiscount > cur.discount` to fail and `batch.js` validation (`inv.discount < 0`) to reject the import.
   - `summary.totalCapital` (line 590) uses `it.true_total_cost || it.unit_price`, misreporting `$0.00` landed cost items.

5. **Import Preview & Invoice Modal Display (`outpost/src/components/SpreadsheetImporterModal.jsx`, `outpost/src/components/ViewInvoiceModal.jsx`)**:
   - `SpreadsheetImporterModal.jsx` line 394 uses `(it.true_total_cost || it.unit_price).toFixed(2)` instead of nullish coalescing (`??`), hiding `$0.00` landed costs, and does not show the parsed invoice subtotal/discount/shipping/tax/net summary before committing.
   - `ViewInvoiceModal.jsx` line 59 computes `baseTotal - discount + shipping + tax` without clamping at `0` for fully-covered promo invoices.

---

## 2. Proposed Changes

### 2.1 `outpost/src/utils/pdfInvoiceParser.js`
- Add a dedicated signed currency parser helper (e.g., `extractSignedCurrency(line)`) that matches monetary tokens including `-$20.00`, `$-20.00`, `- $20.00`, `($20.00)`, `$(20.00)`, `$20.00`, and trailing unsigned decimals, returning `{ raw, value, isNegative }` while preferring the rightmost monetary token on a line.
- Fix section header transitions so lines matching `adjustments` or `auctions won` only `continue` when the line does NOT contain a monetary amount.
- Distinguish summary lines cleanly:
  - `adjustment\s*total|adjustments\s*total|total\s*adjustments` -> `adjustments.adjustmentTotal` (signed value, e.g. `-20.00`).
  - `grand\s*total|invoice\s*total|total\s*due|amount\s*paid|balance\s*due` -> `adjustments.grandTotal`.
  - `subtotal|auctions?\s*won\s*total|items?\s*total` -> `adjustments.subtotal` (never overwrites `grandTotal`).
- Inside the `ADJUSTMENTS` section:
  - Skip column header lines (e.g., `Description Amount`, `Adjustment Amount`).
  - Classify `shipping|freight|delivery|handling|processing|s&h` -> accumulate `adjustments.shipping`.
  - Classify `sales\s*tax|tax` (excluding `tax id` / `exempt`) -> accumulate `adjustments.tax`.
  - Classify `buyer'?s?\s*premium|bp` -> accumulate `adjustments.buyersPremium`.
  - Classify explicit discount keywords (`discount|promo|credit|coupon|voucher|rebate|referral|fan|reward`) OR any unrecognized line inside `ADJUSTMENTS` with a negative amount (such as `Armyatc22 Fan -$20.00`) -> accumulate into `adjustments.rowDiscounts` and record label/amount in `adjustments.entries`.
  - If an unrecognized line inside `ADJUSTMENTS` has a positive amount (non-shipping, non-tax, non-BP fee), accumulate into `adjustments.otherFees` so positive adjustments are not silently dropped.
- Reconcile final invoice `discount` without double-counting:
  - `adjustmentTotal` summarizes the `ADJUSTMENTS` table; never add both `rowDiscounts` and `adjustmentTotal`.
  - If `adjustments.adjustmentTotal` was parsed and is negative:
    - Net row adjustments = `otherFees - rowDiscounts`.
    - If `rowDiscounts === 0` or `Math.abs(netRowAdj - adjustmentTotal) > 0.02`, derive `effectiveDiscount = Math.abs(adjustmentTotal)` (and zero out unmatched `otherFees` if `adjustmentTotal` supersedes them).
    - Otherwise use `rowDiscounts` (and include `otherFees` in `totalTaxAndFees`).
  - If `adjustments.adjustmentTotal` was NOT parsed: use `rowDiscounts`.
  - Cross-check against `adjustments.grandTotal` when present: if `discount === 0` and `grandTotal` is explicitly labeled (`Grand Total` / `Invoice Total` / `Total Due`) and `round2(baseTotal + shipping + totalTaxAndFees - grandTotal) > 0.01`, infer the uncaptured credit as `discount` only if an `ADJUSTMENTS` section was present (preserving normal invoices without adjustments).
- Use `reprorateBatch` (imported from `../../functions/utils/auction.js` via `formulaPreview.js`) to compute exact Hamilton largest-remainder `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, and non-negative `true_total_cost` across single-item and multi-item invoices.
- Ensure `summary.totalCapital` uses `round2(items.reduce((sum, it) => sum + (it.true_total_cost ?? it.unit_price), 0))`.

### 2.2 `outpost/functions/utils/auction.js` & `outpost/src/utils/formulaPreview.js`
- In `computeItemProration` and `reprorateBatch`:
  - Clamp `true_total_cost = Math.max(0, round2((item.unit_price || 0) - prorated_discount + prorated_shipping + prorated_tax))`.
  - For Invoice `#4824988` (`18.46 - 20.00 + 4.11 + 1.80`), result is exact `4.37`.
  - For a multi-item invoice where `base_total - discount + shipping + tax >= 0`, Hamilton largest-remainder cent distribution guarantees item `true_total_cost` values sum to the exact net invoice total to the penny.
  - For an over-discounted invoice where `base_total - discount + shipping + tax < 0`, item `true_total_cost` clamps cleanly to `0`.
- Re-export `reprorateBatch` from `outpost/src/utils/formulaPreview.js` so client parsers use the single canonical server implementation.

### 2.3 `outpost/functions/api/import/batch.js`
- **Preserve & Reconcile Proration Fields**:
  - Replace hardcoded `1, 0, 0, 0` on `INSERT INTO auction_items` with actual item proration values (`proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`).
  - Fix zero-cost fallback on line 153: parse `tc` using `it.true_total_cost !== undefined && it.true_total_cost !== null && it.true_total_cost !== '' && Number.isFinite(Number(it.true_total_cost))` so `$0.00` landed cost is never overwritten with `item_base_total`.
  - Group incoming items by `invoice_ref` / `invoice_id`; when an invoice has `discount`, `shipping`, or `tax` and items omit proration fields (or have zeroed proration), run `reprorateBatch` server-side so stored `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, and `true_total_cost` always reconcile with the parent invoice.
  - Update `ON CONFLICT(id) DO UPDATE` on `auction_items` to also refresh `item_base_total`, `proration_weight`, `prorated_discount`, `prorated_shipping`, `prorated_tax`, `min_sell_price`, and `suggested_list_price`.
- **Idempotent Re-Import Guard for Existing `invoice_ref` (Append Strategy)**:
  - For non-generic invoice references (`ref` not empty and not `'Default'` / `'Imported'`), when `strategy === 'append'` and `inv.id` is not explicitly provided, look up existing `auction_invoices` for `(user_id, invoice_ref)`.
  - If an existing invoice matches:
    - Snapshot the pre-existing invoice row and its existing `auction_items` rows before writing so `cleanupBatch` can **restore** pre-existing rows on error instead of deleting them (strict AUDIT-001 compensating rollback invariant).
    - Reuse the existing `invoice.id` so `auction_invoices` updates `base_total`, `discount`, `shipping`, `tax`, `description`, `date_acquired`, and `import_batch_id` in place instead of creating a duplicate invoice.
    - Match incoming items against existing items under that invoice (by normalized `item_name` + `unit_price`, or matching lot number in `notes`, consuming each existing item at most once) to update cost basis/proration/pricing floor fields in place while strictly preserving `sku`, `status`, `current_list_price`, `actual_sell_price`, `date_sold`, `ebay_listing_id`, and existing sales. Never downgrade a `Sold` or `Listed` item back to `Available`.
    - Insert any unmatched new items normally with fresh SKUs.
  - Keep all SQL statements strictly parameterized with `?` and `.bind()`, executed via `env.DB.batch()` in `CHUNK_SIZE` chunks.

### 2.4 `outpost/src/utils/spreadsheetParser.js`
- Normalize `invDiscount = Math.abs(parseCleanNumber(...))` and accept `adjustmenttotal` / `adjustments` column aliases when negative.
- Clamp `item.true_total_cost = Math.max(0, round2(...))` during proration post-pass.
- Fix `summary.totalCapital` to use `it.true_total_cost ?? it.unit_price`.

### 2.5 `outpost/src/components/SpreadsheetImporterModal.jsx` & `outpost/src/components/ViewInvoiceModal.jsx`
- `SpreadsheetImporterModal.jsx`:
  - Fix item preview landed cost display on line 394 to `(it.true_total_cost ?? it.unit_price).toFixed(2)`.
  - Add a compact invoice financial breakdown strip in the Review step when `parsedData.invoices?.length > 0`, showing Base Total, Discount (highlighted in emerald when `> 0`), Shipping, Tax, and Net Landed Total so the user can visually confirm `-$20.00` and `$4.37` prior to clicking Execute Import.
- `ViewInvoiceModal.jsx`:
  - Clamp `netLandedCost = Math.max(0, round2(baseTotal - discount + shipping + tax))`.

---

## 3. Test Plan

Create `outpost/tests/pristine-invoice-discount-import.test.js` covering:
1. **Pristine Invoice #4824988 (exact prompt scenario)**:
   - Single item Final Price `$18.46`, Shipping & Processing `$4.11`, Tax `$1.80`, ADJUSTMENTS `"Armyatc22 Fan" -$20.00`, `Adjustment Total -$20.00`, `Grand Total $4.37`.
   - Assert parsed invoice: `base_total === 18.46`, `discount === 20.00`, `shipping === 4.11`, `tax === 1.80`.
   - Assert parsed item: `unit_price === 18.46`, `prorated_discount === 20.00`, `prorated_shipping === 4.11`, `prorated_tax === 1.80`, `true_total_cost === 4.37`, `summary.totalCapital === 4.37`.
2. **Standard Pristine invoice without discounts**:
   - Verify `discount === 0`, shipping/tax/buyer's premium prorated accurately, no regression.
3. **Multiple discount/promo rows + `Adjustment Total` (no double-counting)**:
   - Two negative adjustment rows (e.g. `-$15.00` and `-$5.00`) + `Adjustment Total -$20.00` -> `discount === 20.00` (not `40.00`).
4. **Multi-item invoice with discount exceeding item subtotal**:
   - Two items (`$10.00` and `$8.46`, `base_total = $18.46`), `discount = $20.00`, `shipping = $4.11`, `tax = $1.80`, `Grand Total = $4.37`.
   - Assert exact cent-level sum of `prorated_discount === 20.00`, `prorated_shipping === 4.11`, `prorated_tax === 1.80`, and `sum(true_total_cost) === 4.37`.
5. **Discount exceeding entire invoice (`base + shipping + tax < discount`)**:
   - Assert `true_total_cost === 0` (clamped, non-negative) and accepted by `POST /api/import/batch` without 400 validation error and without falling back to `unit_price`.
6. **Parenthesized negative format `($20.00)` and `$-20.00` format**:
   - Assert both are parsed as `discount === 20.00`.
7. **End-to-end `POST /api/import/batch` D1 integration**:
   - Persists `auction_invoices.discount = 20.00` and `auction_items.proration_weight`, `prorated_discount = 20.00`, `prorated_shipping = 4.11`, `prorated_tax = 1.80`, `true_total_cost = 4.37` (no longer `1, 0, 0, 0`).
   - Re-importing Invoice `#4824988` (after an earlier import with `discount = 0` and an item that was already `Listed` with a SKU) updates the existing invoice and item cost basis/proration in place without creating duplicates and without clobbering `sku`, `status`, or `current_list_price`.
   - Simulated mid-batch failure triggers compensating rollback restoring pre-existing invoice and item state intact.

---

## 4. Verification & Post-Flight Checklist

1. Run full Outpost test suite (`node --test tests/*.test.js`) and verify all existing + new tests pass.
2. Run `npm run build` in `e:/TechTrekGT/outpost` and verify zero errors.
3. Audit `git diff --name-only` (confirm only Outpost files + docs touched, zero destructive DDL, zero em dashes).
4. Verify UI changes in Antigravity browser preview (zero console errors, dark-mode contrast, mobile `<640px` layout).
5. Update `e:/TechTrekGT/outpost/docs/03_features.md` and `e:/TechTrekGT/outpost/docs/04_state.md`.
6. Build and deploy Outpost (`cd e:/TechTrekGT/outpost; npm run build; if ($LASTEXITCODE -eq 0) { npm run deploy }`).
