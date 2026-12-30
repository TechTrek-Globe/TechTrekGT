# ADR-0002: Logout Storage Defaults

- Status: Accepted
- Date: 2026-12-30
- Scope: Finance OS local storage hygiene on logout

## Context

FIN-SEC-03 requires that logout clear the pending sync queue while making the IndexedDB wipe-on-logout behavior explicit. The historical record contains a stale, contradictory claim about the default.

## Decision

- The canonical default is **remove on logout (ON)**: local IndexedDB budget data is deleted on explicit sign-out unless the user explicitly disables "Remove Data from This Device on Logout" (`tt_remove_data_on_logout === 'false'`).
- On every logout, the user-scoped pending sync queue `cf_pending_sync:<userId>` and version markers are cleared via `clearPendingSync` in `src/utils/api.js`, called from the logout flow in `src/context/LedgerDataContext.jsx`.
- IndexedDB deletion happens only on explicit sign-out (`reason === 'logout'`) when `tt_remove_data_on_logout !== 'false'`. Session expiry, inactivity timeouts, and all automated reasons never delete local data.
- The setting is surfaced and clearly labeled "On by default." in `src/components/settings/datasync/StorageResetSubPanel.jsx`.

## Historical note

`docs/incident/DIAGNOSIS-2.md` (EV-01, dated 2026-10-06) states that `tt_remove_data_on_logout` defaults to `true` when absent. After a brief period defaulting to `false`, FIN-SEC-03 restored the safer default-ON (`true` unless explicitly set to `'false'`) posture on 2026-12-30. This ADR is the canonical source of truth.
