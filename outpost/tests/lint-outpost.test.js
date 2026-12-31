import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkEmDash,
  checkOutpostSyncSettingsUpsert,
  checkSecretLiterals,
  checkAttentionPricedAtTitle,
  checkJsxMissingSpaceCopy,
  checkZeroTradingTokens,
  checkSyncIntervalGuard
} from '../scripts/lint-outpost.mjs';

describe('scripts/lint-outpost.mjs promoted static checks', () => {
  it('Rule 1: flags literal U+2014 and allows escaped \\u2014', () => {
    const failing = 'const note = "bad \u2014 dash";';
    const clean = 'const re = /[-\\u2014:]+/; const note = "good - dash";';
    assert.equal(checkEmDash(failing, 'src/bad.js').length, 1);
    assert.match(checkEmDash(failing, 'src/bad.js')[0], /\[em-dash\]/);
    assert.equal(checkEmDash(clean, 'src/good.js').length, 0);
  });

  it('Rule 2: flags INSERT OR REPLACE INTO outpost_sync_settings and allows ON CONFLICT DO UPDATE', () => {
    const failing = 'env.DB.prepare("INSERT OR REPLACE INTO outpost_sync_settings (user_id) VALUES (?)")';
    const clean = 'env.DB.prepare("INSERT INTO outpost_sync_settings (user_id) VALUES (?) ON CONFLICT(user_id) DO UPDATE SET ebay_auto_sync = excluded.ebay_auto_sync")';
    assert.equal(checkOutpostSyncSettingsUpsert(failing, 'functions/api/sync/settings.js').length, 1);
    assert.match(checkOutpostSyncSettingsUpsert(failing, 'functions/api/sync/settings.js')[0], /\[d1-upsert\]/);
    assert.equal(checkOutpostSyncSettingsUpsert(clean, 'functions/api/sync/settings.js').length, 0);
  });

  it('Rule 3: flags plaintext VScout password and hardcoded Bearer / MUSE_API_KEY literals', () => {
    assert.equal(checkSecretLiterals('Enter password Outpost to unlock', 'src/Settings.jsx').length, 1);
    assert.equal(checkSecretLiterals('const hdr = "Bearer abcdefghijklmnopqrstuvwxyz1234";', 'src/api.js').length, 1);
    assert.equal(checkSecretLiterals('const MUSE_API_KEY = "sk-test-secret-12345";', 'src/api.js').length, 1);

    const clean = 'const museApiKey = (env.MUSE_API_KEY || "").trim(); const ok = authHeader.startsWith("Bearer ");';
    assert.equal(checkSecretLiterals(clean, 'src/worker.js').length, 0);
  });

  it('Rule 4: flags "Priced at" title interpolating item_landed and allows canonical price', () => {
    const failing = 'title: `${row.sku}: Priced at $${Number(row.item_landed || 0).toFixed(2)}`';
    const clean = 'title: `${row.sku}: Priced at $${Number(row.price || 0).toFixed(2)}`';
    assert.equal(checkAttentionPricedAtTitle(failing).length, 1);
    assert.match(checkAttentionPricedAtTitle(failing)[0], /\[attention-title\]/);
    assert.equal(checkAttentionPricedAtTitle(clean).length, 0);
  });

  it('Rule 5: flags JSX missing space before item/items and allows spaced copy', () => {
    const failingPlural = '<span>{count}items</span>';
    const failingSingular = '<span>{count}item</span>';
    const clean = '<span>{count} {count === 1 ? "item" : "items"}</span>';
    assert.equal(checkJsxMissingSpaceCopy(failingPlural, 'src/View.jsx').length, 1);
    assert.equal(checkJsxMissingSpaceCopy(failingSingular, 'src/View.jsx').length, 1);
    assert.equal(checkJsxMissingSpaceCopy(clean, 'src/View.jsx').length, 0);
  });

  it('Rule 6: flags retired Trading API XML tokens and allows REST-only inventory calls', () => {
    const failing = 'const url = `${base}/sell/inventory/v1/offer?sku=${sku}`; const t = "ReviseFixedPriceItem";';
    const clean = 'const url = `${base}/sell/inventory/v1/offer?sku=${encodeURIComponent(cleanSku)}&limit=10`;';
    assert.equal(checkZeroTradingTokens(failing, 'functions/api/ebay/tokenHelper.js').length, 1);
    assert.match(checkZeroTradingTokens(failing, 'functions/api/ebay/tokenHelper.js')[0], /\[zero-trading\]/);
    assert.equal(checkZeroTradingTokens(clean, 'functions/api/ebay/tokenHelper.js').length, 0);
  });

  it('Rule 7: flags hardcoded 55 sync interval and forbidden interval literals, allows bound interval', () => {
    const failing = 'const interval = 55;';
    const failingLiteral = '<input value={55} />';
    const clean = 'value={syncSettings?.ebay_sync_interval_m ?? 30}';
    assert.equal(checkSyncIntervalGuard(failing, 'src/components/SettingsView.jsx').length, 1);
    assert.match(checkSyncIntervalGuard(failing, 'src/components/SettingsView.jsx')[0], /\[sync-interval\]/);
    assert.equal(
      checkSyncIntervalGuard(failingLiteral, 'src/components/SettingsView.jsx', { forbiddenLiterals: ['value={55}'] }).length,
      1
    );
    assert.equal(
      checkSyncIntervalGuard(clean, 'src/components/SettingsView.jsx', { forbiddenLiterals: ['value={55}', 'value={ 55 }'] }).length,
      0
    );
  });
});
