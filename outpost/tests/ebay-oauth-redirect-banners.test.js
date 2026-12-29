import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = fs.realpathSync.native(path.resolve(__dirname, '..'));

const RAW_LEAK_PATTERNS = [
  /\u2014/,
  /access_denied/i,
  /invalid_scope/i,
  /invalid_state/i,
  /token_exchange/i,
  /server_config/i,
  /missing_params/i,
  /SECRET_STATE/i,
  /sell\./i,
  /commerce\./i,
  /api_scope/i,
  /marketplace\.insights/i,
  /\bAPI\b/,
  /\bHTTP\b/i,
  /\b40[0-9]\b|\b50[0-9]\b/,
  /oauth-status/i,
  /reconsent_needed/i
];

function assertPlainEnglishCopy(text, label) {
  for (const re of RAW_LEAK_PATTERNS) {
    assert.equal(re.test(text), false, `${label} leaked disallowed pattern ${re}: "${text}"`);
  }
}

function stripTags(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('eBay OAuth redirect banners', () => {
  let viteServer;
  let bannerMod;

  before(async () => {
    viteServer = await createServer({
      root: outpostRoot,
      configFile: false,
      logLevel: 'silent',
      plugins: [react()],
      server: { middlewareMode: true },
      appType: 'custom'
    });
    bannerMod = await viteServer.ssrLoadModule('/src/components/EbayConnectBanner.jsx');
  });

  after(async () => {
    if (viteServer) await viteServer.close();
  });

  it('parses redirect params strictly without returning raw error, reason, or state values', () => {
    const { parseEbayOAuthRedirect } = bannerMod;

    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=connected&state=SECRET_STATE_123'),
      { notice: 'connected', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=declined&error=access_denied&state=SECRET_STATE_123'),
      { notice: 'declined', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=declined'),
      { notice: 'declined', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=error&reason=access_denied&state=SECRET_STATE_123'),
      { notice: 'declined', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=error&error=access_denied'),
      { notice: 'declined', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=error&reason=invalid_scope&state=SECRET_STATE_123'),
      { notice: 'error', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&ebay=error&reason=unexpected_weird_val'),
      { notice: 'error', hasOAuthParams: true }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&foo=bar'),
      { notice: null, hasOAuthParams: false }
    );
    assert.deepEqual(
      parseEbayOAuthRedirect('?tab=integrations&state=ORPHAN_STATE'),
      { notice: null, hasOAuthParams: true }
    );
  });

  it('strips only OAuth redirect keys while preserving tab=integrations, unrelated params, and hash', () => {
    const { stripEbayOAuthRedirectParams } = bannerMod;

    const cleaned1 = stripEbayOAuthRedirectParams(
      '/outpost/settings',
      '?tab=integrations&ebay=declined&error=access_denied&reason=user_cancel&state=SECRET_STATE_123&view=compact',
      '#ebay'
    );
    assert.equal(cleaned1, '/outpost/settings?tab=integrations&view=compact#ebay');

    const cleaned2 = stripEbayOAuthRedirectParams(
      '/outpost/settings',
      '?ebay=connected&state=xyz'
    );
    assert.equal(cleaned2, '/outpost/settings');

    const cleaned3 = stripEbayOAuthRedirectParams(
      '/outpost/settings',
      '?tab=integrations&keep=1'
    );
    assert.equal(cleaned3, '/outpost/settings?tab=integrations&keep=1');
  });

  it('resolves and SSR-renders all 5 redirect banner states with exact plain-English copy and zero leaks', () => {
    const { resolveEbayRedirectBanner, EbayOAuthRedirectBanner } = bannerMod;

    const cases = [
      {
        label: 'connected + verified ready (emerald success)',
        input: {
          redirectNotice: 'connected',
          connState: 'connected',
          loading: false,
          status: { connected: true, reconsent_needed: false }
        },
        expectedKind: 'success',
        expectedTone: 'emerald',
        expectedMsg: 'eBay permissions updated. Your store connection is ready.'
      },
      {
        label: 'connected + reconsent_needed true (amber incomplete)',
        input: {
          redirectNotice: 'connected',
          connState: 'connected',
          loading: false,
          status: { connected: true, reconsent_needed: true }
        },
        expectedKind: 'incomplete',
        expectedTone: 'amber',
        expectedMsg: 'eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later.'
      },
      {
        label: 'connected + disconnected / empty-scope fallback (amber incomplete)',
        input: {
          redirectNotice: 'connected',
          connState: 'disconnected',
          loading: false,
          status: { connected: false, reconsent_needed: false }
        },
        expectedKind: 'incomplete',
        expectedTone: 'amber',
        expectedMsg: 'eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later.'
      },
      {
        label: 'connected + missing capability flag (amber incomplete)',
        input: {
          redirectNotice: 'connected',
          connState: 'connected',
          loading: false,
          status: { connected: true, reconsent_needed: false, capability_flags: { offers: false } }
        },
        expectedKind: 'incomplete',
        expectedTone: 'amber',
        expectedMsg: 'eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later.'
      },
      {
        label: 'connected + missing reconsent_needed field (amber incomplete)',
        input: {
          redirectNotice: 'connected',
          connState: 'connected',
          loading: false,
          status: { connected: true }
        },
        expectedKind: 'incomplete',
        expectedTone: 'amber',
        expectedMsg: 'eBay redirected back, but updated permissions were not saved yet. Wait a moment and refresh, or try again later.'
      },
      {
        label: 'connected + still loading (neutral pending)',
        input: {
          redirectNotice: 'connected',
          connState: 'loading',
          loading: true,
          status: null
        },
        expectedKind: 'pending',
        expectedTone: 'pending',
        expectedMsg: 'Checking your updated eBay connection...'
      },
      {
        label: 'declined / access_denied (calm slate cancel)',
        input: {
          redirectNotice: 'declined',
          connState: 'connected',
          loading: false,
          status: { connected: true, reconsent_needed: true }
        },
        expectedKind: 'declined',
        expectedTone: 'slate',
        expectedMsg: 'Permission update cancelled. Your existing eBay connection was not changed.'
      },
      {
        label: 'generic error / unrecognized value (calm amber fallback)',
        input: {
          redirectNotice: 'error',
          connState: 'connected',
          loading: false,
          status: { connected: true, reconsent_needed: true }
        },
        expectedKind: 'error',
        expectedTone: 'amber',
        expectedMsg: 'Could not update eBay permissions right now. Your existing connection was not changed.'
      }
    ];

    for (const tc of cases) {
      const banner = resolveEbayRedirectBanner(tc.input);
      assert.ok(banner, `${tc.label}: expected banner object`);
      assert.equal(banner.kind, tc.expectedKind, `${tc.label}: kind mismatch`);
      assert.equal(banner.tone, tc.expectedTone, `${tc.label}: tone mismatch`);
      assert.equal(banner.message, tc.expectedMsg, `${tc.label}: message mismatch`);

      let dismissed = false;
      const html = renderToStaticMarkup(
        React.createElement(EbayOAuthRedirectBanner, {
          banner,
          onDismiss: () => { dismissed = true; }
        })
      );
      const text = stripTags(html);
      assert.equal(html.includes('data-testid="ebay-oauth-redirect-banner"'), true, `${tc.label}: missing testid`);
      assert.equal(html.includes('aria-label="Dismiss eBay notice"'), true, `${tc.label}: missing dismiss button`);
      assert.equal(text.includes(tc.expectedMsg), true, `${tc.label}: rendered text missing expected copy`);
      assertPlainEnglishCopy(text, tc.label);
      assert.equal(dismissed, false);
    }

    assert.equal(resolveEbayRedirectBanner({ redirectNotice: null }), null);
    assert.equal(
      renderToStaticMarkup(React.createElement(EbayOAuthRedirectBanner, { banner: null, onDismiss: () => {} })),
      ''
    );
  });

  it('invokes dismiss callback cleanly and enforces single banner inside EbayConnectBanner', () => {
    const { EbayOAuthRedirectBanner, EbayConnectBanner, resolveEbayRedirectBanner } = bannerMod;
    let dismissCount = 0;
    const banner = resolveEbayRedirectBanner({ redirectNotice: 'declined' });
    const element = EbayOAuthRedirectBanner({
      banner,
      onDismiss: () => { dismissCount += 1; }
    });
    const dismissButton = element.props.children[1];
    assert.equal(dismissButton.props['aria-label'], 'Dismiss eBay notice');
    dismissButton.props.onClick();
    assert.equal(dismissCount, 1);

    // Controlled with notice renders exactly 1 redirect banner
    const htmlWithNotice = renderToStaticMarkup(
      React.createElement(EbayConnectBanner, {
        redirectNotice: 'connected',
        onDismissRedirectNotice: () => {}
      })
    );
    const matchesWithNotice = htmlWithNotice.match(/data-testid="ebay-oauth-redirect-banner"/g) || [];
    assert.equal(matchesWithNotice.length, 1);
    assert.ok(stripTags(htmlWithNotice).includes('Checking your updated eBay connection...'));

    // Controlled with null renders 0 redirect banners
    const htmlNull = renderToStaticMarkup(
      React.createElement(EbayConnectBanner, {
        redirectNotice: null,
        onDismissRedirectNotice: () => {}
      })
    );
    assert.equal((htmlNull.match(/data-testid="ebay-oauth-redirect-banner"/g) || []).length, 0);

    // Standalone without props renders cleanly with 0 redirect banners on initial SSR pass
    const htmlStandalone = renderToStaticMarkup(React.createElement(EbayConnectBanner));
    assert.equal((htmlStandalone.match(/data-testid="ebay-oauth-redirect-banner"/g) || []).length, 0);
    assert.ok(htmlStandalone.includes('Checking eBay connection status...'));
  });

  it('deduplicates banner ownership across SettingsView and EbayConnectBanner and keeps TABS at 5', () => {
    const settingsSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/SettingsView.jsx'), 'utf8');
    const bannerSrc = fs.readFileSync(path.join(outpostRoot, 'src/components/EbayConnectBanner.jsx'), 'utf8');

    // SettingsView keeps TABS at 5
    const tabsMatch = settingsSrc.match(/const TABS = \[([\s\S]*?)\];/);
    assert.ok(tabsMatch, 'SettingsView TABS array must exist');
    const tabIds = tabsMatch[1].match(/id:\s*'[^']+'/g) || [];
    assert.equal(tabIds.length, 5, 'SettingsView TABS must remain strictly at 5');

    // SettingsView owns mount-time parse & strip and delegates banner rendering to EbayConnectBanner
    assert.match(settingsSrc, /parseEbayOAuthRedirect\(window\.location\.search\)/);
    assert.match(settingsSrc, /stripEbayOAuthRedirectParams\(/);
    assert.match(settingsSrc, /window\.history\.replaceState/);
    assert.match(settingsSrc, /redirectNotice=\{ebayRedirectNotice\}/);
    assert.match(settingsSrc, /onDismissRedirectNotice=\{\(\) => setEbayRedirectNotice\(null\)\}/);
    assert.equal(settingsSrc.includes('<EbayOAuthRedirectBanner'), false, 'SettingsView must not render a duplicate banner');

    // EbayConnectBanner does not re-parse when controlled and never wipes unrelated params
    assert.match(bannerSrc, /if \(isRedirectControlled \|\| typeof window === 'undefined'\) return;/);
    assert.equal(bannerSrc.includes('replaceState({}, \'\', window.location.pathname)'), false);

    // Zero em dashes in modified source files
    assert.equal(settingsSrc.includes('\u2014'), false, 'SettingsView.jsx must contain zero em dashes');
    assert.equal(bannerSrc.includes('\u2014'), false, 'EbayConnectBanner.jsx must contain zero em dashes');
  });
});
