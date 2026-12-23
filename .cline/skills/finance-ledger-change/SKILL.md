---
name: finance-ledger-change
description: Use for any TechTrekGT Finance OS change touching money math, the ledger engine, budget structure, interest routing, Schema V11, structuredBudgetStore, or the Finance Muse API.
---

# Finance Ledger Changes

Finance OS: techtrekgt.com/finance/, Schema V11, D1 finance-os-db, structuredBudgetStore.js. Pure JavaScript, Workers ESM, positional D1 bindings, React 19, Vite 6, Tailwind 3.4, scoped /finance/ subpath.

## Money rules
- All money math in integer cents. No floating-point money anywhere: storage, computation, or API payloads. Convert at the display edge only.
- Interest is its own routed column (Schema V11 Interest Earned). A cent of interest landing in the wrong column is a bug even when totals match.
- Continuity invariants must hold after every change: beginning balance plus activity equals ending balance, per account and per period, to the cent.
- Rounding happens once, at a named place, with the rule stated. Never round intermediate ledger values.

## Change protocol
1. Read `finance/docs/04_state.md` first for current schema and open issues.
2. Write or extend a test that fails on the current code before changing ledger logic. The muse-api ledger and writes tests are the pattern.
3. Run the full finance test suite. Report exact pass and fail counts. A serialization or credential-leak lint failure blocks the change.
4. API responses never contain credential tokens, secrets, or raw auth material. Audit new fields for this explicitly.
5. No destructive remote D1 work, and no remote migration apply, without Jon's separate explicit approval. Local first, always.
6. UI fixes and API fixes are separate. An API change does not fix a sticky-column or rendering bug; verify UI claims in the rendered page, including zero values not clipping.

## Verify
- Recompute one known period by hand from stored cents and compare against the API and UI output.
- Report pass, fail, partial, and not-verified separately, with exact cent values observed.
- Update `finance/docs/04_state.md` in the same task when schema or behavior changes.
