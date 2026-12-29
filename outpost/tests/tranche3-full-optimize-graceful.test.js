/**
 * Tranche 3 (Full Optimize never hard-errors) acceptance tests.
 * Fixture: Fred McGriff bat OP-260727-PBHM (eBay 336898745307),
 * verified tokens: 4W782426, Witnessed, Black.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generateScopedAiListing,
  formatOwnerTitleGuardNote,
  sanitizeOwnerAiMessage
} from '../functions/api/ai/generate-ebay-details.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outpostRoot = path.resolve(__dirname, '..');

function makeMcGriffItem() {
  return {
    title: 'Fred McGriff Signed Black Louisville Slugger Bat JSA Witnessed 4W782426',
    item_name: 'Fred McGriff Signed Black Louisville Slugger Bat JSA Witnessed 4W782426',
    athlete: 'Fred McGriff',
    color: 'Black',
    authenticator: 'JSA',
    authType: 'Witnessed',
    certNumber: '4W782426',
    platform: 'ebay',
    notes: 'OP-260727-PBHM eBay 336898745307'
  };
}

function geminiJson(payloadObj) {
  return new Response(JSON.stringify({
    candidates: [{
      content: { parts: [{ text: JSON.stringify(payloadObj) }] }
    }]
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function withMockFetch(fn, run) {
  const orig = globalThis.fetch;
  globalThis.fetch = fn;
  try {
    return await run();
  } finally {
    globalThis.fetch = orig;
  }
}

describe('Tranche 3: Full Optimize never hard-errors', () => {
  it('retries once with missing verified tokens as hard constraints and succeeds when retry restores them', async () => {
    const prompts = [];
    const logs = [];
    const origInfo = console.info;
    console.info = (msg) => { logs.push(String(msg)); };
    try {
      const res = await withMockFetch(async (_url, init) => {
        const body = JSON.parse(init?.body || '{}');
        const text = body?.contents?.[0]?.parts?.[0]?.text || '';
        prompts.push(text);
        if (prompts.length === 1) {
          return geminiJson({
            title: 'Fred McGriff Signed Baseball Bat',
            description_plain_text: 'Clean autographed bat.'
          });
        }
        return geminiJson({
          title: 'Fred McGriff Signed Black Bat JSA Witnessed 4W782426'
        });
      }, () => generateScopedAiListing({ GEMINI_API_KEY: 'test-key' }, makeMcGriffItem(), 'full_optimize'));

      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /HARD CONSTRAINT/);
      assert.ok(prompts[1].includes('4W782426'));
      assert.ok(prompts[1].includes('Black'));
      assert.equal(res.success, true);
      assert.equal(res.title_retry_attempted, true);
      assert.equal(res.title_retry_succeeded, true);
      assert.equal(res.title_kept, false);
      assert.ok(res.proposed.channel_title.includes('4W782426'));
      assert.ok(res.proposed.channel_title.includes('Witnessed'));
      assert.ok(res.proposed.channel_title.includes('Black'));
      assert.ok(res.correlation_id);
      assert.ok(logs.some(l => l.includes('retry_succeeded') && l.includes(res.correlation_id)));
    } finally {
      console.info = origInfo;
    }
  });

  it('keeps current title and returns rest of valid diff with plain note if retry still drops verified tokens', async () => {
    const logs = [];
    const origInfo = console.info;
    console.info = (msg) => { logs.push(String(msg)); };
    try {
      const res = await withMockFetch(async () => geminiJson({
        title: 'Fred McGriff Signed Baseball Bat',
        description_plain_text: 'Updated description body.'
      }), () => generateScopedAiListing({ GEMINI_API_KEY: 'test-key' }, makeMcGriffItem(), 'full_optimize'));

      assert.equal(res.success, true);
      assert.equal(res.title_retry_attempted, true);
      assert.equal(res.title_retry_succeeded, false);
      assert.equal(res.title_kept, true);
      assert.ok(res.proposed.channel_title.includes('4W782426'));
      assert.ok(res.proposed.channel_title.includes('Witnessed'));
      assert.ok(res.proposed.channel_title.includes('Black'));
      assert.ok(res.proposed.description_plain_text.includes('Updated description body.'));
      assert.equal(res.guard_notes.length, 1);
      assert.match(res.guard_notes[0].message, /^Title kept, AI draft dropped /);
      assert.equal(/TITLE_VERIFIED_TOKEN_MISSING|HTTP 422/i.test(res.guard_notes[0].message), false);
      assert.ok(logs.some(l => l.includes('fallback_kept_title') && l.includes(res.correlation_id)));
    } finally {
      console.info = origInfo;
    }
  });

  it('formats exact plain note for cert/tier/color and strips raw codes in owner copy', () => {
    const note = formatOwnerTitleGuardNote({
      code: 'TITLE_VERIFIED_TOKEN_MISSING',
      missing_details: [
        { key: 'cert_number', label: 'Cert #', value: '4W782426' },
        { key: 'auth_type', label: 'Auth Tier', value: 'Witnessed' },
        { key: 'color', label: 'Color', value: 'Black' }
      ]
    });
    assert.equal(note, 'Title kept, AI draft dropped cert/tier/color.');

    const cleaned = sanitizeOwnerAiMessage('HTTP 422 TITLE_VERIFIED_TOKEN_MISSING: Title kept.');
    assert.equal(/HTTP 422|TITLE_VERIFIED_TOKEN_MISSING/i.test(cleaned), false);
    assert.equal(cleaned, 'Title kept.');
  });

  it('contains zero em dashes across Tranche 3 changed files', () => {
    const files = [
      'functions/api/ai/generate-ebay-details.js',
      'src/components/listing/WorkspaceAiPanel.jsx',
      'src/components/edit/EditTabListing.jsx',
      'tests/tranche3-full-optimize-graceful.test.js'
    ];
    for (const rel of files) {
      const text = fs.readFileSync(path.join(outpostRoot, rel), 'utf8');
      assert.equal(/[\u2013\u2014]/.test(text), false, `${rel} must contain zero em dashes or en dashes`);
    }
  });
});
