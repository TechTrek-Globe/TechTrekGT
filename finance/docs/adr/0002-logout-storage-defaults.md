# ADR-0002: Logout Storage Defaults

- Status: Accepted
- Date: 2026-12-30
- Scope: Finance OS local storage hygiene on logout

## Context

FIN-SEC-03 requires that logout clear the pending sync queue while making the IndexedDB wipe-on-logout behavior explicit. The historical record contains a stale, contradictory claim about the default.

## Decision

- The canonical default is **persist**: local IndexedDB budget data survives logout unless the user explicitly enables "Remove Data from This Device on Logout" (`tt_remove_data_on_logout === 'true'`).
- On every logout, the user-scoped pending sync queue `cf_pending_sync:<userId>` and version markers are cleared via `clearPendingSync` in `src/utils/api.js`, called from the logout flow in `src/context/LedgerDataContext.jsx`.
- IndexedDB deletion happens only on explicit sign-out (`reason === 'logout'`) AND the opt-in flag. Session expiry, inactivity timeouts, and all automated reasons never delete local data.
- The setting is surfaced and clearly labeled in `src/components/settings/datasync/StorageResetSubPanel.jsx`.

## Stale contradiction

`docs/incident/DIAGNOSIS-2.md` (EV-01, dated 2026-10-06) states that `tt_remove_data_on_logout` defaults to `true` when absent. That is no longer accurate: the current default is `false` (persist), as verified in `src/context/LedgerDataContext.jsx` and `src/components/settings/datasync/StorageResetSubPanel.jsx`. This ADR is the canonical source of truth; DIAGNOSIS-2.md is a historical diagnosis and its EV-01 default claim is superseded.
