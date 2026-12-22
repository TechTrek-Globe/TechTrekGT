import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const settingsPath = 'functions/api/sync/settings.js';
const settingsViewPath = 'src/components/SettingsView.jsx';
const bannerPath = 'src/components/EbayConnectBanner.jsx';

describe('Sync Interval Binding Guard', () => {
  it('GET /api/sync/settings defaults ebay_sync_interval_m to 30', () => {
    const content = fs.readFileSync(settingsPath, 'utf8');
    assert.ok(content.includes('ebay_sync_interval_m: 30,'),
      'settings.js DEFAULTS must set ebay_sync_interval_m to 30');
  });

  it('SettingsView interval input is bound to ebay_sync_interval_m from syncSettings (not hardcoded)', () => {
    const content = fs.readFileSync(settingsViewPath, 'utf8');
    assert.ok(content.includes('value={syncSettings?.ebay_sync_interval_m ?? 30}'),
      'SettingsView interval input must bind to syncSettings.ebay_sync_interval_m with fallback 30');
    assert.ok(!content.includes('value={55}') && !content.includes('value={ 55 }'),
      'SettingsView interval input must not hardcode 55');
  });

  it('EbayConnectBanner scheduled pull interval is bound to ebay_sync_interval_m from syncSettings', () => {
    const content = fs.readFileSync(bannerPath, 'utf8');
    assert.ok(content.includes('scheduledPullInterval = syncSettings?.ebay_sync_interval_m ?? 30'),
      'EbayConnectBanner must read scheduledPullInterval from syncSettings.ebay_sync_interval_m with fallback 30');
    assert.ok(!content.includes('55 min') && !content.includes('55min'),
      'EbayConnectBanner must not display hardcoded 55 min');
  });

  it('No hardcoded interval value of 55 exists in interval-related source files', () => {
    const files = [settingsPath, settingsViewPath, bannerPath];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      // Check for hardcoded 55 as an interval value (not part of other numbers)
      const hardcoded55 = content.match(/(?:value|interval|default|:=|=)\s*=?\s*55\b/);
      assert.ok(!hardcoded55,
        `${file} must not contain a hardcoded interval value of 55`);
    }
  });
});
