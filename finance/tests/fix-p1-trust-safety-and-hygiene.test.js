import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatSafeLabel, formatErrorMessage } from '../src/utils/formatters.js';
import { deriveSyncStatus, SYNC_STATES } from '../src/utils/syncStatus.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const financeRoot = path.resolve(__dirname, '..');

function readRel(relPath) {
  return fs.readFileSync(path.join(financeRoot, relPath), 'utf8');
}

describe('P1 Trust, Safety, and Hygiene', () => {
  describe('P1-Entry 1: Fresh browser profile post-verification DB load & recovery', () => {
    it('BudgetMetadataContext resets isDbLoaded/needsCloudInit/loadedForUserId on unverified session and logout', () => {
      const src = readRel('src/context/BudgetMetadataContext.jsx');
      assert.match(src, /const \[needsCloudInit, setNeedsCloudInit\] = useState\(false\)/);
      assert.match(src, /const \[loadedForUserId, setLoadedForUserId\] = useState\(null\)/);
      // Guardrail 2: reset both on logout
      const logoutIdx = src.indexOf('const handleLogout = () =>');
      const logoutBlock = src.slice(logoutIdx, logoutIdx + 1400);
      assert.match(logoutBlock, /setNeedsCloudInit\(false\)/);
      assert.match(logoutBlock, /setLoadedForUserId\(null\)/);
      // Unverified session resets pre-login anonymous isDbLoaded
      assert.match(src, /user\.emailVerified === false[\s\S]{0,300}setIsDbLoaded\(false\)/);
      // Empty IndexedDB for authenticated user uses needsCloudInit instead of immediate dbLoadError
      assert.match(src, /\} else if \(isAuthenticated\) \{[\s\S]{0,600}setDbLoadError\(null\);\s*setNeedsCloudInit\(true\);\s*setLoadedForUserId\(userId\);/);
    });

    it('LedgerDataContext gates reconcile on loadedForUserId, clears dbLoadError unconditionally on 404, and handles 404 in pullCloudRestore', () => {
      const src = readRel('src/context/LedgerDataContext.jsx');
      assert.match(src, /loadedForUserId !== currentUserId/);
      assert.match(src, /if \(dbLoadAttempt > 0\)/);
      // 404 in reconcile does not hide behind stale if (dbLoadError) closure
      const branch404 = src.slice(src.indexOf('} else if (res.status === 404) {'), src.indexOf('} else if (res.status === 404) {') + 600);
      assert.match(branch404, /setMetadataDbLoadError\(null\)/);
      assert.match(branch404, /setMetadataNeedsCloudInit\(false\)/);
      assert.match(branch404, /setMetadataIsDbLoaded\(true\)/);
      assert.doesNotMatch(branch404, /if \(dbLoadError\)/);
      // pullCloudRestore handles 404 cleanly
      const pullBlock = src.slice(src.indexOf('const pullCloudRestore = useCallback'), src.indexOf('const pullCloudRestore = useCallback') + 1200);
      assert.match(pullBlock, /if \(res\.status === 404\)/);
      assert.match(pullBlock, /setMetadataIsDbLoaded\(true\)/);
    });
  });

  describe('P1-Entry 2: Reload header chip parity & epoch-ms timestamp guardrail', () => {
    it('LedgerDataContext validates epoch-ms (> 1e12) and persists dedicated tt_budget_last_synced_at key', () => {
      const src = readRel('src/context/LedgerDataContext.jsx');
      assert.match(src, /const MIN_EPOCH_MS = 1e12/);
      assert.match(src, /tt_budget_last_synced_at:\$\{uid\}/);
      assert.match(src, /useState\(\(\) => readStoredLastSyncedAt\(getCurrentUserId\(\)\)\)/);
      assert.match(src, /const hydrateLastSyncedAt = useCallback/);
      // Logout cleans tt_budget_last_synced_at
      assert.match(src, /localStorage\.removeItem\(`tt_budget_last_synced_at:\$\{uid\}`\)/);
    });

    it('CloudSyncSubPanel propagates ongoingSync.updatedAt back into LedgerDataContext', () => {
      const src = readRel('src/components/settings/datasync/CloudSyncSubPanel.jsx');
      assert.match(src, /hydrateLastSyncedAt/);
      assert.match(src, /hydrateLastSyncedAt\(vers\.ongoingSync\.updatedAt\)/);
    });

    it('deriveSyncStatus returns SYNCED (no persistent amber chip) when hydrated epoch-ms lastSyncedAt is present', () => {
      const status = deriveSyncStatus({
        isAuthenticated: true,
        isSyncing: false,
        syncError: null,
        lastSyncedAt: 1798081234567,
        hasPendingQueue: false
      });
      assert.equal(status.state, SYNC_STATES.SYNCED);
      assert.equal(status.showPersistentChip, false);
      assert.match(status.label, /^Backed up at /);
    });
  });

  describe('P1-3 & P1-4: Signup prefill after sign-out, Remember me default, and autofill attributes', () => {
    it('AuthContext does not store techtrek_saved_email in localStorage and refreshes server-signed rememberedUser on logout', () => {
      const src = readRel('src/context/AuthContext.jsx');
      assert.doesNotMatch(src, /techtrek_saved_email/);
      const logoutBlock = src.slice(src.indexOf('const logout = async'), src.indexOf('logoutRef.current = logout'));
      assert.match(logoutBlock, /fetchRememberedUser\(\)/);
    });

    it('AuthPage and AuthModal default rememberMe to false, clear credentials on register switch, and set autocomplete/id/htmlFor', () => {
      for (const rel of ['src/components/AuthPage.jsx', 'src/components/AuthModal.jsx']) {
        const src = readRel(rel);
        assert.match(src, /const \[rememberMe, setRememberMe\] = useState\(false\)/, `${rel} must default rememberMe to false`);
        assert.match(src, /if \(newMode === 'register'\)[\s\S]{0,250}setEmail\(''\);[\s\S]{0,120}setPassword\(''\);/, `${rel} must clear email and password when switching to register`);
        assert.match(src, /autoComplete=\{mode === 'register' \? 'new-password' : 'current-password'\}/, `${rel} must set new-password/current-password`);
        assert.match(src, /autoComplete="one-time-code"/, `${rel} must set one-time-code on OTP inputs`);
        assert.match(src, /htmlFor=/, `${rel} must associate labels with inputs`);
      }
    });
  });

  describe('P1-5: Registration error specificity (Decision 4 Option A)', () => {
    it('register.js returns privacy-safe 409 copy with sign-in and password-reset guidance', () => {
      const src = readRel('functions/api/auth/register.js');
      assert.match(src, /We could not create an account with that email address\. If you already have an account, sign in or reset your password\./);
    });

    it('AuthContext sets accountMayExist on 409 and AuthPage/AuthModal show Sign in instead and Reset password recovery links', () => {
      const authCtx = readRel('src/context/AuthContext.jsx');
      assert.match(authCtx, /res\.status >= 500 \|\| res\.status === 409/);
      for (const rel of ['src/components/AuthPage.jsx', 'src/components/AuthModal.jsx']) {
        const src = readRel(rel);
        assert.match(src, /Sign in instead/, `${rel} must offer Sign in instead`);
        assert.match(src, /Reset password/, `${rel} must offer Reset password`);
      }
    });
  });

  describe('P1-6: Ledger search month mutation bug', () => {
    it('LedgerView guards IntersectionObserver and handleScroll month/year mutations behind !isFiltered', () => {
      const src = readRel('src/components/LedgerView.jsx');
      assert.match(src, /const isFiltered = Boolean\(\(searchQuery \|\| ''\)\.trim\(\)\) \|\| filterStatus !== 'all'/);
      assert.match(src, /if \(isFiltered\) return;/);
      assert.match(src, /if \(isProgrammaticScrollRef\.current \|\| isFilteredRef\.current\) return;/);
      assert.match(src, /if \(isFilteredRef\.current \|\| isProgrammaticScrollRef\.current\) return;/);
    });

    it('LedgerView captures pre-filter anchor and synchronously restores scroll via useLayoutEffect before IntersectionObserver re-observes', () => {
      const src = readRel('src/components/LedgerView.jsx');
      assert.match(src, /const preFilterAnchorRef = useRef\(null\)/);
      assert.match(src, /const capturePreFilterAnchor = useCallback/);
      assert.match(src, /const alignContainerToAnchor = useCallback/);
      const restoreMatch = src.match(/useLayoutEffect\(\(\) => \{\s*const wasFiltered = wasFilteredRef\.current;/);
      const observerIdx = src.indexOf('const observer = new IntersectionObserver(');
      assert.ok(restoreMatch, 'Expected useLayoutEffect filter restore block');
      assert.ok(observerIdx !== -1, 'Expected IntersectionObserver block');
      assert.ok(restoreMatch.index < observerIdx, 'useLayoutEffect restore must run before IntersectionObserver useEffect');
    });
  });

  describe('P1-7: [object Object] UI label rendering bugs', () => {
    it('formatSafeLabel and formatErrorMessage never emit "[object Object]"', () => {
      assert.equal(formatSafeLabel({ name: 'Checking' }), 'Checking');
      assert.equal(formatSafeLabel({ label: 'Utilities' }), 'Utilities');
      assert.equal(formatSafeLabel({ $$typeof: Symbol.for('react.element'), type: 'span' }, 'fallback'), 'fallback');
      assert.equal(formatSafeLabel([{ name: 'A' }, { label: 'B' }]), 'A, B');
      assert.equal(formatSafeLabel({}, 'default'), 'default');
      assert.equal(formatSafeLabel(null, 'empty'), 'empty');
      assert.equal(formatErrorMessage({ error: { message: 'Invalid field' }, details: ['a', 'b'] }), 'Invalid field (a, b)');
      assert.equal(formatErrorMessage({}, 'Fallback error'), 'Fallback error');
      assert.equal(formatErrorMessage(new Error('Boom')), 'Boom');
      assert.ok(!formatSafeLabel({ nested: { a: 1 } }).includes('[object Object]'));
      assert.ok(!formatErrorMessage({ error: { nested: 1 } }).includes('[object Object]'));
    });

    it('InlineEdit never interpolates React elements into aria-label', () => {
      const src = readRel('src/components/InlineEdit.jsx');
      assert.match(src, /accessibleValueText/);
      assert.match(src, /aria-label=\{`Edit value, current value is \$\{accessibleValueText\}`\}/);
      assert.doesNotMatch(src, /aria-label=\{`Edit value, current value is \$\{formatted\}`\}/);
    });

    it('api.js, SpreadsheetImporter.jsx, and LedgerView.jsx guard object-to-string coercions', () => {
      assert.match(readRel('src/utils/api.js'), /formatSafeLabel\(data\?\.error/);
      assert.match(readRel('src/components/SpreadsheetImporter.jsx'), /formatSafeLabel\(cell, ''\)/);
      assert.match(readRel('src/components/LedgerView.jsx'), /formatSafeLabel\(getDailyMatrixCell/);
    });
  });

  describe('P1-8: Explicit in-app delete confirmations (zero window.confirm/window.alert)', () => {
    it('ConfirmDialog exists with role="alertdialog" and Escape key handling', () => {
      const src = readRel('src/components/ConfirmDialog.jsx');
      assert.match(src, /role="alertdialog"/);
      assert.match(src, /aria-modal="true"/);
      assert.match(src, /e\.key === 'Escape'/);
    });

    it('Zero native window.confirm or window.alert calls remain across finance/src/components', () => {
      const componentsDir = path.join(financeRoot, 'src', 'components');
      const walk = (dir) => {
        const out = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out.push(...walk(full));
          else if (entry.name.endsWith('.jsx') || entry.name.endsWith('.js')) out.push(full);
        }
        return out;
      };
      for (const file of walk(componentsDir)) {
        const content = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(content, /\bwindow\.(confirm|alert)\(/, `Native dialog found in ${path.relative(financeRoot, file)}`);
      }
    });

    it('All previously unconfirmed destructive actions wire ConfirmDialog', () => {
      for (const rel of [
        'src/components/settings/AccountsPeoplePanel.jsx',
        'src/components/settings/BillsSplitsPanel.jsx',
        'src/components/AmortizationView.jsx',
        'src/components/settings/datasync/CloudSyncSubPanel.jsx',
        'src/components/ShareLedgerModal.jsx',
        'src/components/AppLayout.jsx',
        'src/components/AdminView.jsx'
      ]) {
        const src = readRel(rel);
        assert.match(src, /<ConfirmDialog/, `${rel} must render ConfirmDialog`);
      }
      const billsSrc = readRel('src/components/settings/BillsSplitsPanel.jsx');
      assert.doesNotMatch(billsSrc, /createPortal/, 'BillsSplitsPanel should use shared ConfirmDialog instead of inline portal modal');
    });
  });

  describe('P1-9: Hide Debugging tab from regular (non-admin) users', () => {
    it('SettingsView, SettingsModal, and SyncQueueSubPanel gate Debugging strictly on isAdmin', () => {
      for (const rel of ['src/components/SettingsView.jsx', 'src/components/SettingsModal.jsx']) {
        const src = readRel(rel);
        assert.match(src, /const isAdmin = user\?\.role === 'admin' \|\| Boolean\(user\?\.isAdmin\)/, `${rel} must compute isAdmin`);
        assert.match(src, /\.\.\.\(isAdmin \? \[\{[\s\S]{0,120}id: 'debug'/, `${rel} must hide debug nav item for non-admins`);
        assert.match(src, /\{isAdmin && activeSection === 'debug' && \(\s*<DebugConsolePanel \/>\s*\)\}/, `${rel} must gate DebugConsolePanel on isAdmin`);
        assert.match(src, /if \(!isAdmin && settingsTab === 'debug'\)/, `${rel} must redirect non-admins away from debug tab`);
      }
      const queueSrc = readRel('src/components/settings/datasync/SyncQueueSubPanel.jsx');
      assert.match(queueSrc, /\{isAdmin && \(\s*<div className="p-4 rounded-xl bg-slate-900\/60/);
    });
  });
});
