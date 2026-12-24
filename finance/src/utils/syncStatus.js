/**
 * Truthful cloud sync state derivation helpers (P0).
 * Ensures the UI never claims "Account Synced" while last synced is pending,
 * syncing, or failed.
 */

export const SYNC_STATES = {
  SIGNED_OUT: 'signed_out',
  NOT_BACKED_UP: 'not_backed_up',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  FAILED: 'failed',
  QUEUED: 'queued'
};

/**
 * Formats a timestamp or time string into a concise human-readable clock time.
 * @param {string|number|Date|null|undefined} value
 * @returns {string|null}
 */
export function formatSyncTime(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }
    // Already a formatted clock string such as "10:42:15 PM"
    return trimmed;
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * Computes the canonical, truthful sync state and label for headers and panels.
 * @param {Object} params
 * @param {boolean} params.isAuthenticated
 * @param {boolean} [params.isSyncing]
 * @param {string|null} [params.syncError]
 * @param {string|number|Date|null} [params.lastSyncedAt]
 * @param {boolean} [params.hasPendingQueue]
 * @returns {{ state: string, label: string, shortLabel: string, tone: string, showPersistentChip: boolean, canRetry: boolean }}
 */
export function deriveSyncStatus({
  isAuthenticated = false,
  isSyncing = false,
  syncError = null,
  lastSyncedAt = null,
  hasPendingQueue = false
} = {}) {
  if (!isAuthenticated) {
    return {
      state: SYNC_STATES.SIGNED_OUT,
      label: 'Sign-in required',
      shortLabel: 'Local only',
      tone: 'slate',
      showPersistentChip: false,
      canRetry: false
    };
  }

  if (isSyncing) {
    return {
      state: SYNC_STATES.SYNCING,
      label: 'Syncing...',
      shortLabel: 'Syncing...',
      tone: 'blue',
      showPersistentChip: true,
      canRetry: false
    };
  }

  if (syncError) {
    return {
      state: SYNC_STATES.FAILED,
      label: `Sync failed: ${syncError}`,
      shortLabel: 'Sync failed',
      tone: 'rose',
      showPersistentChip: true,
      canRetry: true
    };
  }

  const formattedTime = formatSyncTime(lastSyncedAt);

  if (hasPendingQueue) {
    return {
      state: SYNC_STATES.QUEUED,
      label: formattedTime
        ? `Changes queued (last backed up at ${formattedTime})`
        : 'Not backed up yet (changes queued)',
      shortLabel: 'Queued',
      tone: 'amber',
      showPersistentChip: true,
      canRetry: true
    };
  }

  if (formattedTime) {
    return {
      state: SYNC_STATES.SYNCED,
      label: `Backed up at ${formattedTime}`,
      shortLabel: `Backed up ${formattedTime}`,
      tone: 'emerald',
      showPersistentChip: false,
      canRetry: false
    };
  }

  return {
    state: SYNC_STATES.NOT_BACKED_UP,
    label: 'Not backed up yet',
    shortLabel: 'Not backed up yet',
    tone: 'amber',
    showPersistentChip: true,
    canRetry: true
  };
}

/**
 * Computes a truthful local persistence label for Settings headers.
 * Never claims "Auto-saved" if a local save failed or changes are only queued.
 * @param {Object} params
 * @param {string|null} [params.saveError]
 * @param {boolean} [params.isSyncing]
 * @param {boolean} [params.hasPendingQueue]
 * @param {string|null} [params.syncError]
 * @returns {{ label: string, tone: string }}
 */
export function deriveLocalSaveLabel({
  saveError = null,
  isSyncing = false,
  hasPendingQueue = false,
  syncError = null
} = {}) {
  if (saveError) return { label: 'Save failed', tone: 'rose' };
  if (isSyncing) return { label: 'Syncing...', tone: 'blue' };
  if (hasPendingQueue || syncError) return { label: 'Saved locally (cloud pending)', tone: 'amber' };
  return { label: 'Saved locally', tone: 'emerald' };
}
