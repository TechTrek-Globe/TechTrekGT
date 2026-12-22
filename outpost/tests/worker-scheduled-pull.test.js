import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import worker, {
  SCHEDULED_PULL_CRON,
  parseUtcTimestampMs,
  isScheduledPullDue,
  runScheduledPullCron
} from '../src/worker.js';
import { executeEbayPull } from '../functions/api/ebay/sync-all.js';
import { recordSyncRun } from '../functions/utils/syncLogger.js';

function createMockDb(initialRows = {}) {
  const settingsMap = new Map();
  for (const row of (initialRows.outpost_sync_settings || [])) {
    settingsMap.set(row.user_id, { ...row });
  }
  const historyRows = [];
  const items = (initialRows.auction_items || []).map(i => ({ ...i }));
  const queries = [];

  return {
    settingsMap,
    historyRows,
    items,
    queries,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...params) {
          args = params;
          return stmt;
        },
        async first() {
          queries.push({ op: 'first', sql, args });
          if (sql.includes('FROM outpost_sync_settings WHERE user_id = ?')) {
            return settingsMap.get(args[0]) || null;
          }
          if (sql.includes('FROM ebay_oauth_tokens')) {
            return null;
          }
          if (sql.includes('FROM auction_market_alerts')) {
            return null;
          }
          return null;
        },
        async all() {
          queries.push({ op: 'all', sql, args });
          if (sql.includes('FROM outpost_sync_settings') && sql.includes('WHERE ebay_auto_sync = 1')) {
            const rows = Array.from(settingsMap.values())
              .filter(r => Number(r.ebay_auto_sync) === 1)
              .sort((a, b) => {
                const ta = a.last_ebay_sync_at || '1970-01-01';
                const tb = b.last_ebay_sync_at || '1970-01-01';
                return String(ta).localeCompare(String(tb));
              });
            return { results: rows };
          }
          if (sql.includes('FROM outpost_sync_settings')) {
            return { results: Array.from(settingsMap.values()) };
          }
          if (sql.includes('FROM auction_items')) {
            return { results: items.filter(i => !args[0] || i.user_id === args[0]) };
          }
          return { results: [] };
        },
        async run() {
          queries.push({ op: 'run', sql, args });
          if (sql.includes('INSERT INTO outpost_sync_history')) {
            historyRows.push({
              id: args[0],
              user_id: args[1],
              sync_type: args[2],
              status: args[3],
              items_total: args[4],
              items_synced: args[5],
              items_failed: args[6],
              error_message: args[7]
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes('INSERT INTO outpost_sync_settings') && sql.includes('last_ebay_sync_at = datetime(\'now\')')) {
            const uid = args[0];
            const existing = settingsMap.get(uid) || {
              user_id: uid,
              ebay_auto_sync: 0,
              ebay_sync_interval_m: 30,
              vscout_auto_sync: 0,
              vscout_sync_interval_m: 60
            };
            settingsMap.set(uid, {
              ...existing,
              last_ebay_sync_at: '2026-12-22 19:30:00',
              last_ebay_sync_status: 'success',
              last_ebay_sync_error: null
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes('INSERT INTO outpost_sync_settings') && sql.includes("'failed'")) {
            const uid = args[0];
            const errMsg = args[5];
            const existing = settingsMap.get(uid) || {
              user_id: uid,
              ebay_auto_sync: 0,
              ebay_sync_interval_m: 30
            };
            settingsMap.set(uid, {
              ...existing,
              last_ebay_sync_status: 'failed',
              last_ebay_sync_error: errMsg
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (sql.includes('INSERT INTO outpost_sync_settings') && sql.includes("'partial'")) {
            const uid = args[0];
            const errMsg = args[5];
            const existing = settingsMap.get(uid) || {
              user_id: uid,
              ebay_auto_sync: 0,
              ebay_sync_interval_m: 30
            };
            settingsMap.set(uid, {
              ...existing,
              last_ebay_sync_status: 'partial',
              last_ebay_sync_error: errMsg
            });
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        }
      };
      return stmt;
    },
    async batch(stmts) {
      const results = [];
      for (const s of stmts) results.push(await s.run());
      return results;
    }
  };
}

describe('Outpost Worker Scheduled Pull Cron', () => {
  it('wrangler.jsonc configures all 3 separate cron triggers', () => {
    const wrangler = JSON.parse(fs.readFileSync('wrangler.jsonc', 'utf8'));
    assert.deepEqual(
      wrangler.triggers?.crons,
      ['0 10 * * *', '0 11 * * *', '*/30 * * * *']
    );
  });

  it('parseUtcTimestampMs normalizes SQLite space-separated UTC timestamps without 5-hour drift', () => {
    const sqliteTs = '2026-12-22 15:49:36';
    const expectedMs = Date.parse('2026-12-22T15:49:36Z');
    assert.equal(parseUtcTimestampMs(sqliteTs), expectedMs);
    assert.equal(parseUtcTimestampMs('2026-12-22T15:49:36Z'), expectedMs);
    assert.equal(parseUtcTimestampMs('2026-12-22T10:49:36-05:00'), expectedMs);
    assert.ok(Number.isNaN(parseUtcTimestampMs(null)));
    assert.ok(Number.isNaN(parseUtcTimestampMs('')));
  });

  it('isScheduledPullDue handles SQLite UTC timestamp strings, grace buffer, custom intervals, and auto_sync=0', () => {
    const baseMs = Date.parse('2026-12-22T16:19:36Z'); // exactly 30 min after 2026-12-22 15:49:36 UTC

    // Disabled user never runs
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 0, ebay_sync_interval_m: 30, last_ebay_sync_at: null }, baseMs),
      false
    );

    // Null last_ebay_sync_at runs when auto sync is on
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: null }, baseMs),
      true
    );

    // Exactly 30 min after space-separated SQLite UTC timestamp -> DUE
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 15:49:36' }, baseMs),
      true
    );

    // 10 min elapsed on 30 min interval -> SKIP
    const tenMinLater = Date.parse('2026-12-22T15:59:36Z');
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 15:49:36' }, tenMinLater),
      false
    );

    // Grace buffer boundary: 28.5 min elapsed runs; 27 min elapsed skips
    const twentyEightHalf = Date.parse('2026-12-22T16:18:06Z');
    const twentySeven = Date.parse('2026-12-22T16:16:36Z');
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 15:49:36' }, twentyEightHalf),
      true
    );
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 15:49:36' }, twentySeven),
      false
    );

    // Custom 60m interval: 40m elapsed skips, 59m elapsed runs
    const fortyMin = Date.parse('2026-12-22T16:29:36Z');
    const fiftyNineMin = Date.parse('2026-12-22T16:48:36Z');
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 60, last_ebay_sync_at: '2026-12-22 15:49:36' }, fortyMin),
      false
    );
    assert.equal(
      isScheduledPullDue({ ebay_auto_sync: 1, ebay_sync_interval_m: 60, last_ebay_sync_at: '2026-12-22 15:49:36' }, fiftyNineMin),
      true
    );
  });

  it('scheduled() routes */30 cron to pull only and 0 11 * * * (EST 6 AM) to nightly Attention only', async () => {
    const db = createMockDb({
      outpost_sync_settings: [
        { user_id: 'u-auto', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 10:00:00' },
        { user_id: 'u-off', ebay_auto_sync: 0, ebay_sync_interval_m: 30, last_ebay_sync_at: null }
      ]
    });

    const pullCalls = [];
    const attentionCalls = [];
    const deps = {
      executeEbayPull: async (_env, userId, opts) => {
        pullCalls.push({ userId, opts });
        return { httpStatus: 200, body: { success: true, status: 'success', updated_count: 0, conflict_count: 0, failed_count: 0 } };
      },
      runAttentionDetection: async (_env, userId, opts) => {
        attentionCalls.push({ userId, opts });
        return { ok: true };
      }
    };

    // 1. 30-minute pull cron at 11:00 UTC (same wall clock as nightly EST 6 AM, separate invocation)
    const elevenUtc = Date.parse('2026-12-22T11:00:00Z');
    await worker.scheduled({ cron: SCHEDULED_PULL_CRON, scheduledTime: elevenUtc }, { DB: db }, null, deps);
    assert.equal(pullCalls.length, 1);
    assert.equal(pullCalls[0].userId, 'u-auto');
    assert.equal(pullCalls[0].opts.actor, 'system_job');
    assert.equal(attentionCalls.length, 0);

    // 2. Nightly 11:00 UTC cron in EST (6:00 AM ET) runs Attention only, no pull
    pullCalls.length = 0;
    attentionCalls.length = 0;
    await worker.scheduled({ cron: '0 11 * * *', scheduledTime: elevenUtc }, { DB: db }, null, deps);
    assert.equal(pullCalls.length, 0);
    assert.equal(attentionCalls.length, 2);
    assert.equal(attentionCalls[0].opts.mode, 'full');
    assert.equal(attentionCalls[0].opts.trigger, 'nightly');

    // 3. Nightly 10:00 UTC cron in EST (5:00 AM ET) skips Attention and pull
    const tenUtc = Date.parse('2026-12-22T10:00:00Z');
    attentionCalls.length = 0;
    await worker.scheduled({ cron: '0 10 * * *', scheduledTime: tenUtc }, { DB: db }, null, deps);
    assert.equal(pullCalls.length, 0);
    assert.equal(attentionCalls.length, 0);
  });

  it('runScheduledPullCron caps execution to 1 due user per tick (oldest last_ebay_sync_at first)', async () => {
    const db = createMockDb({
      outpost_sync_settings: [
        { user_id: 'u-newer', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 14:00:00' },
        { user_id: 'u-older', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 12:00:00' },
        { user_id: 'u-disabled', ebay_auto_sync: 0, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-20 00:00:00' }
      ]
    });
    const pulled = [];
    const res = await runScheduledPullCron(
      { DB: db },
      new Date('2026-12-22T15:00:00Z'),
      async (_env, userId, opts) => {
        pulled.push({ userId, actor: opts.actor });
        return { httpStatus: 200, body: { status: 'success', updated_count: 1, conflict_count: 0, failed_count: 0 } };
      }
    );
    assert.equal(res.executed, true);
    assert.deepEqual(pulled, [{ userId: 'u-older', actor: 'system_job' }]);
  });

  it('failure and partial sync runs do NOT advance last_ebay_sync_at', async () => {
    const prevTs = '2026-12-22 15:49:36';
    const db = createMockDb({
      outpost_sync_settings: [
        { user_id: 'u1', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: prevTs }
      ]
    });

    await recordSyncRun({ DB: db }, 'u1', { syncType: 'ebay', status: 'partial', errorMessage: 'partial err' });
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_at, prevTs);
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_status, 'partial');

    await recordSyncRun({ DB: db }, 'u1', { syncType: 'ebay', status: 'failed', errorMessage: 'token err' });
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_at, prevTs);
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_status, 'failed');

    await recordSyncRun({ DB: db }, 'u1', { syncType: 'ebay', status: 'success' });
    assert.notEqual(db.settingsMap.get('u1').last_ebay_sync_at, prevTs);
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_status, 'success');
  });

  it('executeEbayPull enforces cooldown when last_ebay_sync_at is fresh SQLite UTC', async () => {
    const db = createMockDb({
      outpost_sync_settings: [
        { user_id: 'u1', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: '2026-12-22 15:49:36' }
      ]
    });
    const res = await executeEbayPull(
      { DB: db },
      'u1',
      { isAutoPoll: true, actor: 'system_job', nowMs: Date.parse('2026-12-22T15:51:00Z') }
    );
    assert.equal(res.httpStatus, 200);
    assert.equal(res.body.skipped, true);
    assert.equal(res.body.reason, 'cooldown');
  });

  it('executeEbayPull returns 401 and preserves last_ebay_sync_at when eBay auth fails', async () => {
    const prevTs = '2026-12-22 14:00:00';
    const db = createMockDb({
      outpost_sync_settings: [
        { user_id: 'u1', ebay_auto_sync: 1, ebay_sync_interval_m: 30, last_ebay_sync_at: prevTs }
      ],
      auction_items: [
        { id: 'item-1', user_id: 'u1', sku: 'OP-TEST-1', ebay_listing_id: '123456789012', status: 'Listed' }
      ]
    });
    const res = await executeEbayPull(
      { DB: db, TOKEN_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
      'u1',
      { isAutoPoll: true, actor: 'system_job', nowMs: Date.parse('2026-12-22T15:00:00Z') }
    );
    assert.equal(res.httpStatus, 401);
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_at, prevTs);
    assert.equal(db.settingsMap.get('u1').last_ebay_sync_status, 'failed');
  });

  it('contains zero em dashes across modified source and test files', () => {
    const files = [
      'wrangler.jsonc',
      'src/worker.js',
      'functions/api/ebay/sync-all.js',
      'src/context/InventoryContext.jsx',
      'tests/worker-scheduled-pull.test.js'
    ];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      assert.equal(content.includes('\u2014'), false, `${file} must not contain em dashes`);
    }
  });
});
