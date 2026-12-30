# Implementation Plan: Finance OS Interest Calculation and Per-Account Posting Timing

**Date:** 2026-12-30
**Workspace:** `e:/TechTrekGT/finance`
**Status:** Plan-first (read-only diagnosis complete; no source code, migrations, or living docs modified)
**Scope:** Interest accrual, formula, rounding, lock-boundary interaction, classification, and per-account posting schedule across client UI and Cloudflare Worker / MUSE API paths.

---

## 1. Current Interest Implementation (Exact Behavior and Code References)

Client and Worker already share the same pure-JS ESM modules. There is no separate Worker copy of `ledgerEngine.js`: `functions/api/muse/handlers.js:15-21` imports directly from `src/utils/ledgerEngine.js` and `src/utils/interestEngine.js`, and `src/utils/ledgerRows.js:10-33` also imports from `src/utils/ledgerEngine.js` and `src/utils/interestEngine.js`.

### 1.1 Per-Account Interest Configuration Schema

| Setting | Default (`DEFAULT_INTEREST_SETTINGS`) | Mortgage Checking (V12) | HOA Savings (V12) | Reference |
|---|---|---|---|---|
| `enabled` | `false` | `true` | `true` | `src/utils/interestEngine.js:31-79` |
| `apyPercent` | `0` | `0.01` | `0.01` | `src/utils/interestEngine.js:31-79` |
| `scheduleType` | `'last_business_day'` | `'monthly_day'` | `'last_business_day'` | `src/utils/interestEngine.js:31-79` |
| `nominalDay` | `'last'` | `15` | `'last'` | `src/utils/interestEngine.js:31-79` |
| `businessDayAdjustment` | `'prior'` | `'prior'` | `'prior'` | `src/utils/interestEngine.js:31-79` |
| `balanceBasis` | `'ledger_total_end'` | `'ledger_total_end'` | `'ledger_total_end'` | `src/utils/interestEngine.js:31-79` |
| `roundingMode` | `'half_up'` | `'half_up'` | `'half_up'` | `src/utils/interestEngine.js:31-79` |
| `actualMatchWindowDays` | `10` | `10` | `10` | `src/utils/interestEngine.js:31-79` |

- Runtime opt-in guard: `resolveAccountInterestConfig` (`src/utils/interestEngine.js:87-128`) forces `enabled: false, apyPercent: 0` when `account.interestSettings` is absent.
- Migration V12 (`src/migrations/budgetMigrations.js:1271-1391`) initializes `interestSettings` on accounts missing it, matching names/IDs containing `mortgage` or `hoa`, and disabling all other accounts.
- MUSE API read parity (`functions/api/muse/handlers.js:83-98`): `withV12ReadDefaults` applies V12 defaults only when `schemaVersion < 12` and `account.interestSettings` is absent.
- Persistence: `ACCOUNT_KNOWN_KEYS` in `functions/utils/structuredBudgetStore.js:291-295` omits `interestSettings`, so `extractUnknownFields` (`functions/utils/structuredBudgetStore.js:338-347`) stores it inside `finance_accounts.extra_json`, and `readStructuredBudget` (`functions/utils/structuredBudgetStore.js:921-927`) restores it verbatim. No dedicated D1 columns currently exist (`finance-schema.sql:134-150`).
- Payload validation: `src/worker.js:317-340` validates top-level `accounts[]` scalar fields and allows unknown sub-keys like `interestSettings`, without validating `interestSettings` internal keys or ranges. `src/utils/api.js:258-270` forwards `accounts` untouched.

### 1.2 Posting Date Logic

- `getInterestCreditDateForMonth(config, year, month)` (`src/utils/interestEngine.js:181-189`):
  - If `!config || config.scheduleType === 'last_business_day' || config.nominalDay === 'last'`, calls `adjustToBusinessDay(new Date(year, month, daysInMonth), 'prior')` (line 184). **Ignores `config.businessDayAdjustment`.**
  - Otherwise clamps `targetDay = Math.min(Math.max(1, parseInt(config.nominalDay, 10) || 15), daysInMonth)` (line 186) and calls `adjustToBusinessDay(new Date(year, month, targetDay), config.businessDayAdjustment || 'prior')` (lines 187-188).
- `adjustToBusinessDay` (`src/utils/businessDays.js:189-203`) steps by `-1` (`'prior'`) or `+1` (`'next'`) until `isBusinessDay` (`src/utils/businessDays.js:158-163`) returns `true`.
- `isBusinessDay` rejects Saturday (`dow === 6`), Sunday (`dow === 0`), **and all 11 US Federal Reserve bank holidays** (`getUsBankHolidaysForYear`, `src/utils/businessDays.js:114-137`). There is no weekend-only preceding-Friday mode.
- `describeInterestSchedule` (`src/utils/interestEngine.js:147-162`) hardcodes `'Last business day of month'` when `scheduleType === 'last_business_day' || nominalDay === 'last'`, ignoring `businessDayAdjustment`.

### 1.3 Accrual Window, Average Daily Balance, Formula, and Rounding

- Accrual window (`getInterestAccrualPeriodForMonth`, `src/utils/interestEngine.js:199-210`):
  - `priorCredit = getInterestCreditDateForMonth(config, prevYear, prevMonth)`
  - `currentCredit = getInterestCreditDateForMonth(config, year, month)`
  - `startIso = priorCredit + 1 calendar day`, `endIso = currentCredit`, `days = diffCalendarDays(startIso, endIso) + 1`.
  - Always anchored to the **scheduled** prior credit date; never resets to an off-schedule actual posting date.
- Average daily balance (`computeAverageDailyBalance`, `src/utils/interestEngine.js:256-291`):
  - Iterates day-by-day over `[startIso, endIso]` (guard: `count < 65`).
  - Uses `currentDayPreInterestBalance` on `endIso` to prevent circularity, `balanceHistory.get(iso)` on earlier days, and `lastKnown` (seeded from `fallbackBalance`) when a date precedes `balanceHistory`.
- Formula (`computeEstimatedInterest`, `src/utils/interestEngine.js:224-243`):
  - Returns `0` if `avgDailyBalance <= 0`, `apyPercent <= 0`, or `accrualDays <= 0`.
  - Computes linear `raw = bal * (apy / 100) * (days / 365)`.
  - Rounds with `roundHalfUp2(raw)` (`src/utils/interestEngine.js:136-141`): `sign * Math.floor(Math.abs(val) * 100 + 0.5 + 1e-12) / 100`, normalizing `-0` to `0`.
  - Fallback branch uses `round2` (`src/utils/formatters.js`).
- Bucket routing (`applyBucketRoutingAndSpillover`, `src/utils/ledgerEngine.js:54-83`):
  - `interestAmt` routes strictly to `regEnding` (signed).
  - `otherAmt` routes to `extraEnding` when `showExtra` is true (falls back to `regEnding` when false).
  - Bidirectional deficit spillover (`spilloverToReg` / `spilloverToExtra`) preserves `regEnding + extraEnding === totalEnd` to the exact cent.

### 1.4 Lock-Boundary, Override Matching, and Import Routing

- `computeEffectiveLockBoundary` (`src/utils/ledgerEngine.js:464-525`):
  - In import mode, `effectiveLockEnd` is `todayStr` if an active transaction already posted today, else `yesterdayStr`.
- `resolveAccountInterestForDate` (`src/utils/interestEngine.js:487-583`):
  - **Tier 1 (lines 516-524):** Explicit `dailyMatrix["${accId}_${monthKey}_${day}_interest_amount"]` (including explicit `0`) always wins (`status: 'actual'` or `'suppressed'`).
  - **Tier 2 (lines 536-550):** `findActualInterestInWindow` (`src/utils/interestEngine.js:312-383`) scans `+/- actualMatchWindowDays` (default `10`) across `dailyMatrix[..._interest_amount]` and active transactions matching `interest` in `description`, `notes`, or `category`. If found elsewhere, the scheduled date yields `{ amount: 0, status: 'paid_other_day' }`.
  - **Tier 3 (lines 553-582):**
    - Closed past months (`isLockedDay && monthKey < todayMonthKey`): returns `$0.00` (`status: 'locked_none'`). No retroactive rewrite.
    - Current locked month (`isLockedDay && monthKey === todayMonthKey`): returns estimated amount (`status: 'unpaid_planned'`).
    - Unlocked dates: returns estimated amount (`status: 'estimated'`).
- Import routing (`src/utils/spreadsheet.js:432-446, 700-710`):
  - Matches `descLower.includes('interest') || notesLower.includes('interest') || category.includes('interest')`.
  - Credits add to `matrixUpdates[interestKey]`; debits subtract `Math.abs(actualAmount)` into `matrixUpdates[interestKey]`.
  - Merge-path note: `matrixUpdates[interestKey]` starts from `0` (does not seed from `nextDailyMatrix[interestKey]`), preventing doubling on re-import of the same row.
- Pure-interest classifier (`src/utils/interestClassifier.js:10, 18-22`):
  - `PURE_INTEREST_DESC = ['interest', 'interest credit', 'interest earned']`.
  - Used by `migratePureInterestEntries` (`src/migrations/budgetMigrations.js:1187-1253`) and MUSE API writes (`functions/api/muse/handlers.js:798`).
- Deduplication in history/YTD:
  - `getAccountInterestYtd` (`src/utils/interestEngine.js:417-463`) and `getInterestRecentTransactions` (`src/utils/columnTooltipUtils.js:369-444`) read `dailyMatrix[..._interest_amount]` first, then active interest transactions deduplicated by `${accountId}_${isoDate}`.

### 1.5 Verified Simulation of All 18 Bank Actual Months

Running `getInterestCreditDateForMonth` and `getInterestAccrualPeriodForMonth` against the current V12 defaults produces:

- **Mortgage Checking (2025-07 to 2026-12, 18 months, nominal 15th):**
  - Matches all 5 weekend roll dates reported by bank actuals: `2025-11-14` (Sat 15th -> Fri), `2026-02-13` (Sun 15th -> Fri), `2026-03-13` (Sun 15th -> Fri), `2026-08-14` (Sat 15th -> Fri), `2026-11-13` (Sun 15th -> Fri), plus `2026-12-15` (Tue).
  - None of the 18 historical nominal 15ths fell on a US Federal Reserve weekday holiday.
  - **Upcoming divergence:** `2027-02-15` is **Monday, Presidents Day**. Current `adjustToBusinessDay(..., 'prior')` moves it to **`2027-02-12` (Fri)** (3 days early); a weekend-only preceding-Friday roll posts on **`2027-02-15` (Mon)**.
- **HOA Savings (2025-06 to 2026-11, 18 months, month-end):**
  - Matches all 6 weekend roll dates reported by bank actuals: `2025-08-29` (Sun 31st -> Fri), `2025-11-28` (Sun 30th -> Fri), `2026-01-30` (Sat 31st -> Fri), `2026-02-27` (Sat 28th -> Fri), `2026-10-30` (Sat 31st -> Fri), `2026-05-29` (Sun 31st -> Fri).
  - None of the 18 historical month-ends fell on a US Federal Reserve weekday holiday.
  - **Upcoming divergence:** `2027-05-31` is **Monday, Memorial Day**. Current `adjustToBusinessDay(..., 'prior')` moves it to **`2027-05-28` (Fri)** (3 days early); a weekend-only preceding-Friday roll posts on **`2027-05-31` (Mon)**.

---

## 2. Root Causes

### 2.1 Posting-Date and Schedule Root Causes

1. **`last_business_day` hardcodes `'prior'` and ignores `config.businessDayAdjustment` (`src/utils/interestEngine.js:183-185`).**
   Even though `AccountsPeoplePanel.jsx:1919-1931` renders the Business-Day Adjustment selector for both `monthly_day` and `last_business_day`, selecting `'none'` or `'next'` on a month-end account has zero effect on credit dates or accrual periods. `describeInterestSchedule` (`src/utils/interestEngine.js:151-153`) similarly hardcodes `'Last business day of month'`.
2. **No weekend-only preceding-Friday roll option (`src/utils/businessDays.js:158-203`).**
   Both accounts' historical actuals follow a preceding-Friday roll on Sat/Sun. Today `'prior'` conflates weekend rolling with US Federal Reserve bank holidays. While 2025-2026 happened to have zero weekday Fed holidays on the 15th or month-end, `2027-02-15` (Presidents Day) and `2027-05-31` (Memorial Day) will roll 3 days early to Friday unless weekend-only rolling is explicitly supported and verified against the bank's actual posting behavior.
3. **Accrual schedule naming and UX clarity (`src/utils/interestEngine.js:147-162`, `src/components/settings/AccountsPeoplePanel.jsx:1889-1933`).**
   Current UI labels say "Monthly Nominal Day" and "Last Business Day of Month" without distinguishing calendar month-end vs last banking day vs weekend-only preceding-Friday roll, or warning which dates roll early.
4. **No explicit per-account posting schedule preset for legacy/non-V12 accounts migrated after V12 or created manually.**
   Newly created accounts omit `interestSettings`, so `resolveAccountInterestConfig` disables them rather than letting the user opt into a month-end + preceding-Friday default schedule in the account modal.

### 2.2 Calculation, Classification, and Parity Root Causes

1. **`"Interest Paid"` is missing from `isPureInterestDescription` (`src/utils/interestClassifier.js:10, 18-22`).**
   - `DEFAULT_INTEREST_ALIASES` (`src/utils/interestEngine.js:29`) explicitly includes `'Interest Paid'`.
   - Both Mortgage Checking and HOA bank exports use `"Interest Paid"` (confirmed by `src/migrations/budgetMigrations.js:938-975`).
   - Because `isPureInterestDescription` only accepts `'interest'`, `'interest credit'`, and `'interest earned'`:
     - `migratePureInterestEntries` (`src/migrations/budgetMigrations.js:1187-1253`) leaves legacy `"Interest Paid"` cells in `other_amount` (routing them to **Extra** instead of **Reg**, hiding them from YTD totals and header tooltips, and making them invisible to `findActualInterestInWindow` if no matching transaction row exists).
     - `POST /api/muse` (`functions/api/muse/handlers.js:798`) classifies `"Interest Paid"` as `'other'` (`other_credit_amount`) instead of `'interest'` (`interest_amount`).
   - Note: exact match `'interest paid'` still rejects `'Loan Interest Paid'` (preserving `tests/finance-interest-other-formatter.test.js:371`).
2. **Accrual period does not reset on the prior actual posting date (`src/utils/interestEngine.js:199-210`).**
   When an actual interest entry posts off-schedule (for example, late on Dec 21 instead of Dec 15), the next period (Jan 15) still computes `startIso = 2026-12-16` (31 days) instead of `2026-12-22` (25 days). This causes day-count drift whenever a bank posts early or late.
3. **APY vs APR linear formula discrepancy (`src/utils/interestEngine.js:238`).**
   The setting is labeled `apyPercent` ("APY Percent (%)"), but `computeEstimatedInterest` applies simple linear APR math: `bal * (apy / 100) * (days / 365)` instead of daily-compounded APY math: `bal * (Math.pow(1 + apy / 100, days / 365) - 1)`.
   - Impact at `0.01% APY`: difference is `< $0.000002`/mo (zero effect on rounded cents `$0.01-$0.03`).
   - Impact at `4.00% APY` (`$5,000`, `31d`): linear overstates interest by `$0.30`/mo (`$16.99` vs `$16.68`).
   - Day-count basis is fixed at `365` (actual/365). In leap years (2028), `365` vs `366` differs by `< $0.00008`/mo at `0.01% APY`.
4. **Why bank actuals land at `$0.01-$0.03` even with exact posting dates:**
   - At `0.01% APY`, half-cent rounding boundaries sit at roughly `$600` (`$0.01`), `$1,825` (`$0.02`), and `$3,042` (`$0.03`) average balance over 30 days.
   - Weekend rolls swing accrual length from `28` to `33` days (`~18%` change, up to `~$0.005` at `$3,500`), crossing rounding boundaries.
   - Banks may also calculate interest on collected/available balance and carry fractional sub-cent balances internally across months. Finance OS cannot observe hidden bank sub-cent carry, so imported/locked actuals remain authoritative.
5. **`LedgerView.jsx` `'all'` accounts mode uses the wrong lock boundary for `accBills` (`src/components/LedgerView.jsx:1467, 1493`).**
   In `'all'` view, `billValues[b.id]` is computed using the combined `'all'` view `isLockedDay`, then summed into `accBills` for each account's `accPreInt.totalEnd` and `accHist`. If one account has a transaction today (`effectiveLockEnd = todayStr`) while another does not (`yesterdayStr`), `accHist` and the interest estimate in `'all'` view can diverge from single-account view.
6. **Missing server-side validation for `account.interestSettings` (`src/worker.js:317-340`).**
   Malformed `interestSettings` values (negative APY, invalid `scheduleType`, out-of-range `nominalDay`, invalid `businessDayAdjustment`) are not rejected at `/api/sync/backup`.
7. **Merge re-import note on same-day multiple interest rows (`src/utils/spreadsheet.js:435-445`).**
   Single-row re-import is idempotent (does not double-count), which is desirable. However, two distinct interest transactions on the same day across separate merge imports will overwrite rather than sum unless deduplicated by transaction ID/key.

---

## 3. Concrete Fix Design

Keep the change minimal, pure JS (ESM/JSX, zero TypeScript), and fully shared between client and Worker. Preserve Extra-to-Reg spillover, pure-interest-to-Reg routing, and all existing locked actuals.

### 3.1 Per-Account Posting Schedule Config

Extend `account.interestSettings` with backward-compatible fields (keeping existing `scheduleType`, `nominalDay`, and `businessDayAdjustment` values working):

```js
{
  enabled: boolean,                  // default false for new/unknown accounts
  apyPercent: number,                // >= 0, e.g. 0.01
  scheduleType: 'last_business_day' | 'monthly_day',
  nominalDay: 'last' | 1..31,        // 'last' when scheduleType === 'last_business_day'
  businessDayAdjustment: 'preceding_friday' | 'prior' | 'next' | 'none',
  rateBasis: 'apy_daily_compound' | 'apr_linear', // optional; default 'apr_linear' or 'apy_daily_compound' (see below)
  accrualResetMode: 'actual_or_scheduled' | 'scheduled', // default 'actual_or_scheduled'
  balanceBasis: 'ledger_total_end',
  roundingMode: 'half_up',
  actualMatchWindowDays: 0..20       // default 10
}
```

- **Weekend roll helper** in `src/utils/businessDays.js`:
  - Add `'preceding_friday'` normalization in `normalizeBusinessDayAdjustment` (mapping `'preceding_friday'`, `'weekend_prior'`, `'friday_prior'`).
  - In `adjustToBusinessDay`: when `mode === 'preceding_friday'`, step `-1` ONLY while `dow === 0 || dow === 6` (Saturday `-1` -> Friday, Sunday `-2` -> Friday; weekday holidays stay on their nominal date).
  - Add label `'preceding Friday (weekend roll)'` in `formatBusinessDayAdjustment`.
  - **Existing `'prior'` behavior stays untouched** for earners (e.g., Gym Credit `-1 biz day` and Presidents Day checks in `tests/fix-gym-schedule-and-interest.test.js:65-72` continue to pass unchanged).
- **Respect `businessDayAdjustment` on month-end schedules** in `src/utils/interestEngine.js`:
  - Line 184: replace hardcoded `'prior'` with `const adjustment = config?.businessDayAdjustment || 'prior'; return adjustToBusinessDay(new Date(year, month, daysInMonth), adjustment);`.
  - Update `describeInterestSchedule` (`src/utils/interestEngine.js:147-162`) so month-end displays the active rule:
    - `'none'`: `'Last calendar day of month'`
    - `'preceding_friday'`: `'Last day of month (preceding Friday)'`
    - `'prior'`: `'Last business day of month'`
    - `'next'`: `'Last day of month (next business day)'`
  - For `monthly_day`, keep clamping `Math.min(Math.max(1, day), daysInMonth)` for Feb 28/29 and 30-day months.
- **Default for new accounts & V12/V13 presets:**
  - `DEFAULT_INTEREST_SETTINGS`: `enabled: false, apyPercent: 0, scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'preceding_friday'`.
  - Mortgage Checking default: `enabled: true, apyPercent: 0.01, scheduleType: 'monthly_day', nominalDay: 15, businessDayAdjustment: 'preceding_friday'`.
  - HOA Savings default: `enabled: true, apyPercent: 0.01, scheduleType: 'last_business_day', nominalDay: 'last', businessDayAdjustment: 'preceding_friday'`.
  - Bills Checking / other accounts: `enabled: false, apyPercent: 0`.
  - Decision point before implementation: confirm whether USAA actually posts `2027-02-15` (Presidents Day) and `2027-05-31` (Memorial Day) on Monday (`'preceding_friday'`) or Friday (`'prior'`). Until confirmed, keeping `'preceding_friday'` matches the user's stated rule and bank-actual observations.

### 3.2 Accrual Period Reset on Actual Posting Date

Update `getInterestAccrualPeriodForMonth(config, year, month, options = {})` (`src/utils/interestEngine.js:199-210`):

- Accept optional `priorActualMatch` (or `{ accountId, dailyMatrix, transactions, accountInterestTxns }`).
- Compute scheduled `priorScheduledIso` from `prevMonth`.
- If `config.accrualResetMode !== 'scheduled'` and lookup context is supplied, call `findActualInterestInWindow` centered on `priorScheduledIso` using `config.actualMatchWindowDays`.
  - If `hasActual && !isSuppressedZero && matchedDate`, use `matchedDate` as `priorAnchorIso` (provided `matchedDate < currentCreditIso`).
  - Otherwise fall back to `priorScheduledIso`.
- Set `startIso = priorAnchorIso + 1 day`, `endIso = currentCreditIso`, `days = diffCalendarDays(startIso, endIso) + 1`.
- Guard `days` to `[0, 65]` (matching `computeAverageDailyBalance`).
- Pass the existing `dailyMatrix`, `transactions`, and `accountInterestTxns` from `resolveAccountInterestForDate` (`src/utils/interestEngine.js:563`) into `getInterestAccrualPeriodForMonth`. This requires zero extra simulation passes and preserves O(D) performance.

### 3.3 Formula Accuracy (`apy_daily_compound` vs `apr_linear`)

- In `computeEstimatedInterest` (`src/utils/interestEngine.js:224-243`):
  - Add optional `rateBasis = 'apy_daily_compound'` (wait: check backward compatibility with existing tests first!):
    - At `0.01% APY`, both formulas yield identical rounded cents on all realistic checking/savings balances (`$0`-`$50,000`).
    - At `4.00% APY`, `apy_daily_compound` (`bal * (Math.pow(1 + apy / 100, days / 365) - 1)`) accurately reflects true APY while `apr_linear` (`bal * (apy / 100) * (days / 365)`) reflects nominal APR.
  - Default `rateBasis` to `'apy_daily_compound'` when omitted on new calculations (or retain `'apr_linear'` if any existing high-APY fixture expects linear math; audit confirms existing tests only use `0.01% APY` where both match to the cent).
  - Keep `roundHalfUp2` (`half_up`) and preserve zero/negative balance returning `$0.00`.
  - Document clearly in UI tooltip that `actual/365` and bank sub-cent carry explain residual +/- `$0.01` differences before actuals import.

### 3.4 Pure `"Interest Paid"` Classification Fix

- In `src/utils/interestClassifier.js:10, 18-22`:
  - Add `'interest paid'` to `PURE_INTEREST_DESC` and the strict equality check in `isPureInterestDescription`:
    `normalized === 'interest' || normalized === 'interest credit' || normalized === 'interest earned' || normalized === 'interest paid'`.
  - Keeps strict full-string matching: `'Loan Interest Paid'`, `'Interest Paid | Fee'`, and `'Interest Earned Bonus'` remain rejected (`false`).
- Client Migration V13 (`src/migrations/budgetMigrations.js`): re-run idempotent `migratePureInterestEntries` so existing profiles saved at V12 automatically promote pure `"Interest Paid"` rows from `other_amount` to `interest_amount` (routing to **Reg** instead of **Extra**, preserving `totalEnd` to the exact cent).
- MUSE API (`functions/api/muse/handlers.js:798`) automatically picks up `"Interest Paid"` via the shared import from `src/utils/interestClassifier.js`.

### 3.5 Client / Worker Parity & `'all'` View Bug Fix

- No duplicate `ledgerEngine.js` file exists; keep single-source imports in `src/utils/ledgerRows.js` and `functions/api/muse/handlers.js`.
- Fix `LedgerView.jsx:1493` in `'all'` accounts mode: compute `accBills` using each account's `isAccLocked` (`perAccLockBoundaries.get(a.id)`) via `resolveBillDayValue` instead of reusing `billValues[b.id]` computed under the `'all'` view lock boundary.
- Add `validateInterestSettings` inside `validateBudgetPayloadDetailed` (`src/worker.js:317-340`):
  - Require `interestSettings` (when present) to be a plain object.
  - Validate `enabled` (boolean), `apyPercent` (finite `0..100`), `scheduleType` (`'monthly_day' | 'last_business_day'`), `nominalDay` (`'last'` or integer `1..31`), `businessDayAdjustment` (`'preceding_friday' | 'prior' | 'next' | 'none'`), `actualMatchWindowDays` (integer `0..20`), and optional `rateBasis` (`'apy_daily_compound' | 'apr_linear'`) / `accrualResetMode` (`'actual_or_scheduled' | 'scheduled'`).

### 3.6 UI Controls and Tooltips

In `src/components/settings/AccountsPeoplePanel.jsx:1840-2010`:
- Add `<option value="preceding_friday">Preceding Friday (Weekend Roll Only)</option>` to the Adjustment dropdown (keeping `prior`, `next`, `none`).
- Add a concise tooltip/helper beneath Schedule Rule and Adjustment explaining:
  - Month-end uses the last calendar day of the month (28/29 in Feb, 30, or 31).
  - Preceding Friday rolls Sat/Sun back to Friday while keeping weekday bank holidays on their nominal date; Prior Business Day also rolls back before US Federal Reserve holidays.
- Change APY input `step` from `"0.01"` to `"0.001"` so fractional basis-point rates save cleanly.
- Update the info box (`AccountsPeoplePanel.jsx:1956-1958`) to reflect the active formula (`APY daily compound` or `APR linear`), actual/365, and actual-posting accrual reset (`day after prior actual or scheduled credit date through current credit date`).
- In the Interest preview button (`AccountsPeoplePanel.jsx:830-850`), keep showing APY, next date, and estimated amount; tooltip includes schedule label from updated `describeInterestSchedule`.
- In `src/components/ColumnHeaderHoverTooltip.jsx:280-324`:
  - Show updated `scheduleLabel` (which now reflects weekend roll vs Fed biz-day roll vs no adjustment).
  - Optionally add a single compact line for `Accrual Window` (e.g., `11/14 - 12/15 (32d)`) sourced from `interestHeaderMeta` in `LedgerView.jsx:2290-2355`.

---

## 4. Migration, Backward Compatibility, and D1 Plan

### 4.1 Recommended Path: Zero D1 DDL Migration (Client Budget Schema V13)

`finance_accounts.extra_json` already stores and restores `account.interestSettings` losslessly (`functions/utils/structuredBudgetStore.js:291-295, 338-347, 921-927`). This is the smallest change with zero schema risk:

1. Bump `CURRENT_BUDGET_SCHEMA_VERSION` from `12` to `13` (`src/migrations/budgetMigrations.js:13`).
2. Migration V12 -> V13 (`migrateInterestTimingV13`, strictly idempotent):
   - Re-run `migratePureInterestEntries` so any legacy pure `"Interest Paid"` matrix cells move from `other_amount` to `interest_amount` (Reg), preserving `totalEnd` to the exact cent.
   - Do **not** overwrite owner-disabled `enabled: false`, custom `apyPercent`, or explicit custom `scheduleType` / `nominalDay` / `businessDayAdjustment`.
   - For accounts whose `interestSettings` match untouched V12 defaults (`businessDayAdjustment === 'prior'`), keep `'prior'` or opt into `'preceding_friday'` ONLY if we confirm bank behavior for weekday Fed holidays (recommended: upgrade untouched V12 Mortgage/HOA defaults to `'preceding_friday'` with explicit `rateBasis: 'apy_daily_compound'` and `accrualResetMode: 'actual_or_scheduled'`; preserve any user-customized settings).
   - For legacy accounts missing `interestSettings`, leave runtime opt-in `enabled: false` (`resolveAccountInterestConfig`) so old test fixtures and unconfigured accounts never silently gain projected interest.
3. `withV12ReadDefaults` (`functions/api/muse/handlers.js:83-98`) stays unchanged for `< V12` read parity; add no retroactive mutation to historical `dailyMatrix` actuals.
4. Keep existing `migrationSyncPendingRef` / `didMigrateOnLoad` dirty-state sync so V13 persists to D1 automatically on load without manual edits.

### 4.2 Optional Versioned D1 Migration Plan (Only If Promoting Columns Later)

If future SQL querying/reporting needs dedicated columns on `finance_accounts` (not required for this fix):

- File: `finance/migrations/0017_account_interest_settings.sql` (staged with `git add -f` per workspace rules).
- Columns (all nullable or defaulted so existing rows stay valid):
  ```sql
  ALTER TABLE finance_accounts ADD COLUMN interest_enabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE finance_accounts ADD COLUMN interest_apy_percent REAL NOT NULL DEFAULT 0.0;
  ALTER TABLE finance_accounts ADD COLUMN interest_schedule_type TEXT NOT NULL DEFAULT 'last_business_day';
  ALTER TABLE finance_accounts ADD COLUMN interest_nominal_day TEXT NOT NULL DEFAULT 'last';
  ALTER TABLE finance_accounts ADD COLUMN interest_biz_day_adj TEXT NOT NULL DEFAULT 'preceding_friday';
  ```
- **Pre-migration backup:** Capture a Cloudflare D1 Time Travel bookmark before remote apply (`npx wrangler d1 time-travel info finance-os-db`) and record the bookmark ID in the deploy log.
- **Post-migration checks (read-only):**
  - `PRAGMA foreign_key_check;` (expect 0 rows).
  - `SELECT COUNT(*) FROM finance_accounts;` (matches pre-migration count).
  - `SELECT ledger_id, id, name, json_extract(extra_json, '$.interestSettings') FROM finance_accounts LIMIT 20;` (confirm `extra_json` intact).
- **Rollback / forward-fix:**
  - Because `extra_json` remains the fallback source of truth during dual-read, rolling back Worker code alone restores full prior behavior without destructive SQL.
  - For hard data corruption, restore D1 via the recorded Time Travel bookmark. Avoid dropping columns on SQLite in-place; use a forward-fix migration if a column default or backfill needs correction.

### 4.3 Live Read-Only Verification Queries (Post-Implementation)

Run read-only against `finance-os-db` after deploying (no writes):
- Confirm Mortgage/HOA `interestSettings` JSON and schema version `13` persisted in `finance_ledger_settings` / `finance_accounts.extra_json`.
- Confirm zero pure `"Interest Paid"` cells remain in `finance_daily_matrix` with `field_key = 'other_desc'`.
- Confirm `GET /finance/api/health`, `GET /finance/api/accounts`, and `GET /finance/api/accounts/:id/ledger` agree with UI projections (authenticated smoke test or read-only curl on `/health` returning `200`).

---

## 5. Unit Test Plan

Add/extend tests in `tests/fix-gym-schedule-and-interest.test.js`, `tests/finance-interest-other-formatter.test.js`, and `tests/fix-v12-persistence-and-parity.test.js`:

1. **HOA month-end Sat/Sun-to-Friday roll (all 18 actual months, `2025-06` to `2026-11`):**
   - Assert Sat rolls: `2026-01-30`, `2026-02-27`, `2026-10-30`.
   - Assert Sun rolls: `2025-08-29`, `2025-11-28`, `2026-05-29`.
   - Assert weekday month-ends unchanged (`2025-06-30`, `2025-07-31`, `2025-10-31`, `2026-03-31`, etc.).
2. **Mortgage 15th Sat/Sun-to-Friday roll (all 18 actual months, `2025-07` to `2026-12`):**
   - Assert Sat rolls: `2025-11-14`, `2026-08-14`.
   - Assert Sun rolls: `2026-02-13`, `2026-03-13`, `2026-11-13`.
   - Assert weekday 15ths unchanged (`2025-07-15`, `2026-12-15`, etc.).
3. **Weekend-only (`preceding_friday`) vs Fed holiday (`prior`) divergence:**
   - Mortgage `2027-02-15` (Presidents Day, Mon): `preceding_friday` -> `2027-02-15`; `prior` -> `2027-02-12`.
   - HOA `2027-05-31` (Memorial Day, Mon): `preceding_friday` -> `2027-05-31`; `prior` -> `2027-05-28`.
   - `last_business_day` respects `'none'`, `'next'`, `'prior'`, and `'preceding_friday'` (no longer hardcoded `'prior'`).
4. **February short months & clamping:**
   - Non-leap Feb 2027: `last` + `preceding_friday` -> `2027-02-26` (Sun 28th -> Fri); `monthly_day: 31` + `none` -> `2027-02-28`.
   - Leap Feb 2028: `last` + `preceding_friday` -> `2028-02-29` (Tue); `monthly_day: 31` + `none` -> `2028-02-29`.
   - Leap Feb 2024: `last` + `preceding_friday` -> `2024-02-29` (Thu).
5. **Accrual period reset on actual posting date:**
   - Late actual on `2026-12-21` (scheduled `2026-12-15`): Jan 2027 accrual window starts `2026-12-22`, ends `2027-01-15` (`25` days, not `31`).
   - Suppressed `0` on `2026-12-15` falls back to scheduled prior anchor `2026-12-15`.
6. **APY daily compounding vs APR linear:**
   - `0.01% APY`: matches `$0.01-$0.03` identically under both `apy_daily_compound` and `apr_linear`.
   - `4.00% APY`, `$5,000`, `31d`: `apy_daily_compound` -> `$16.68`, `apr_linear` -> `$16.99`.
   - Zero/negative average balances return `$0.00`.
7. **`"Interest Paid"` pure classification & V13 migration:**
   - `isPureInterestDescription('Interest Paid') === true`, `'  INTEREST PAID  '` -> `true`.
   - `'Loan Interest Paid'` remains `false`; `'Interest Paid | Fee'` remains `false`.
   - V13 migration moves pure `"Interest Paid"` from `other_amount` to `interest_amount`, routing to **Reg** with `totalEnd` preserved and Extra-to-Reg spillover intact.
   - Re-running V13 is strictly idempotent.
8. **Imported historical interest lock boundaries & no double-counting:**
   - Locked past month with actual `interest_amount` preserves exact bank value (`$0.01-$0.03`, `status: 'actual'`).
   - Locked past month with NO actual stays `$0.00` (`status: 'locked_none'`).
   - Current locked month with no actual projects `unpaid_planned` on scheduled posting date.
   - Off-schedule actual inside `actualMatchWindowDays` suppresses scheduled estimate (`status: 'paid_other_day'`).
   - Client (`calculateRunningBalanceAsOf`), `buildAccountLedgerRows`, and MUSE API (`handleAccountLedger`, `handleAccounts`, `handleDashboard`) match to the exact cent.
9. **`'all'` view lock-boundary parity:**
   - Two accounts where only Account A has a transaction today: Account B's interest estimate in `'all'` view matches its single-account view estimate.
10. **Worker payload validation:**
    - `validateBudgetPayloadDetailed` accepts valid `interestSettings` including `'preceding_friday'` and rejects negative `apyPercent`, invalid `scheduleType`, `nominalDay: 32`, or `actualMatchWindowDays: 25`.

---

## 6. Risks and Open Questions

- **Open Question (Weekday Fed Holidays):** Do USAA Mortgage Checking and HOA Savings keep interest postings on Monday holidays (`2027-02-15` Presidents Day, `2027-05-31` Memorial Day) or roll them back to Friday? Historical 2025-2026 actuals did not hit a weekday Fed holiday, so either rule matches past data.
- **Residual +/- `$0.01` estimation variance:** Without visibility into the bank's collected balance or carried fractional sub-cents, future estimates may differ by `$0.01` near half-cent boundaries; locked imported actuals always override estimates.
- **High-APY accounts:** Switching default `rateBasis` from `'apr_linear'` to `'apy_daily_compound'` lowers projections for high-APY accounts (accurate to APY semantics). Keep `'apr_linear'` selectable if an account quotes nominal APR.
- **Existing V12 test assertions:** `tests/fix-v12-persistence-and-parity.test.js` and `tests/fix-gym-schedule-and-interest.test.js` check `CURRENT_BUDGET_SCHEMA_VERSION` and V12 defaults; update assertions referencing `V12` / `prior` only where intentionally superseded by V13 / `preceding_friday`.

---

## 7. Implementation Sequence (After Review Approval)

1. `src/utils/businessDays.js`: add `'preceding_friday'` adjustment mode and label.
2. `src/utils/interestEngine.js`: respect `businessDayAdjustment` on `last_business_day`, update `describeInterestSchedule`, add actual-posting accrual reset option, add `apy_daily_compound` vs `apr_linear` support, update defaults.
3. `src/utils/interestClassifier.js`: add `'interest paid'` exact match.
4. `src/migrations/budgetMigrations.js`: add idempotent V13 migration (`migratePureInterestEntries` + safe untouched default update).
5. `src/components/LedgerView.jsx`: fix `'all'` view `accBills` per-account lock boundary; pass accrual window metadata to header tooltip.
6. `src/components/settings/AccountsPeoplePanel.jsx` and `src/components/ColumnHeaderHoverTooltip.jsx`: add `'preceding_friday'` option, APY `step="0.001"`, and accurate formula/schedule copy.
7. `src/worker.js`: add `validateInterestSettings` in `validateBudgetPayloadDetailed`.
8. Unit tests across the cases in Section 5; run `npm run lint:quiet`, `npm test`, `npm run test:unit`, `npm run build`, and `npx wrangler deploy --dry-run`.
9. Update `docs/03_features.md` and `docs/04_state.md` after implementation lands.
