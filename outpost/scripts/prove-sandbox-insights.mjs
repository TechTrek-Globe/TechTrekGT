/**
 * Local dev-only Sandbox Marketplace Insights proof script.
 * Zero Production route. Never writes to outpost-db. Never prints tokens or secrets.
 *
 * Usage (PowerShell 5.1, Sandbox only):
 *   $env:EBAY_ENV='sandbox'
 *   $env:EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED='true'
 *   $env:EBAY_SANDBOX_CLIENT_ID='<sbx-app-id-with-SBX>'
 *   $env:EBAY_SANDBOX_CLIENT_SECRET='<sbx-cert-id>'
 *   node scripts/prove-sandbox-insights.mjs "baseball"
 */

import {
  evaluateSandboxInsightsGate,
  searchSandboxMarketplaceInsights
} from '../functions/utils/ebayInsightsGuard.js';

const query = String(process.argv[2] || 'baseball').trim();
const gate = evaluateSandboxInsightsGate(process.env);

if (!gate.allowed) {
  console.log(JSON.stringify({
    ok: false,
    outcome: 'blocked',
    reason: gate.reason,
    subrequests: 0,
    note: 'Sandbox Insights proof requires EBAY_ENV=sandbox, EBAY_MARKETPLACE_INSIGHTS_SANDBOX_ENABLED=true, and -SBX- sandbox credentials.'
  }, null, 2));
  process.exit(1);
}

const result = await searchSandboxMarketplaceInsights(process.env, { query, limit: 3 });
console.log(JSON.stringify({
  ok: result.ok,
  environment: result.environment,
  outcome: result.outcome,
  http_status: result.http_status || null,
  correlation_id: result.correlation_id,
  total: result.total || 0,
  sample_count: result.items.length,
  subrequests: result.subrequests
}, null, 2));
process.exit(result.ok ? 0 : 1);
