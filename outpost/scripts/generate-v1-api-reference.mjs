import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROUTE_MANIFEST } from '../src/worker.js';
import { V1_ROUTE_CATALOG } from '../functions/utils/v1RouteCatalog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_PATH = path.resolve(__dirname, '../docs/v1-api-reference.md');

function toV1Path(pattern) {
  return `/outpost/api/v1${pattern.replace(/^\/api/, '')}`;
}

function formatAuthScope(auth) {
  switch (auth) {
    case 'session':
      return 'Muse API Key (`X-Muse-Api-Key`) or Session Cookie';
    case 'bearer_or_secret':
      return 'Muse API Key (`X-Muse-Api-Key`), Bearer/Integration Secret, or Session Cookie';
    case 'session_admin':
      return 'Cookie Admin Only (`is_admin = 1`; Muse API Key excluded)';
    case 'webhook':
      return 'eBay Cryptographic Signature (`X-EBAY-SIGNATURE` / HMAC)';
    case 'public':
      return 'Public (No auth required)';
    default:
      return String(auth || 'Unknown');
  }
}

export function buildV1ApiReferenceMarkdown() {
  const manifestKeys = new Set();
  const missing = [];
  const rows = [];

  for (const route of ROUTE_MANIFEST) {
    const key = `${route.method} ${route.pattern}`;
    manifestKeys.add(key);
    const meta = V1_ROUTE_CATALOG[key];
    if (!meta) {
      missing.push(key);
      continue;
    }
    rows.push({
      method: route.method,
      v1Path: toV1Path(route.pattern),
      legacyPath: `/outpost${route.pattern}`,
      auth: formatAuthScope(route.auth),
      group: meta.group,
      summary: meta.summary,
      payload: meta.payload,
      audit: meta.audit
    });
  }

  const orphaned = Object.keys(V1_ROUTE_CATALOG).filter(k => !manifestKeys.has(k));
  if (missing.length > 0 || orphaned.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`Missing catalog entries: ${missing.join(', ')}`);
    if (orphaned.length > 0) parts.push(`Orphaned catalog entries: ${orphaned.join(', ')}`);
    throw new Error(`Route catalog parity check failed: ${parts.join(' | ')}`);
  }

  const lines = [
    '# Outpost Tracker v1 API Reference (Generated from Route Table)',
    '',
    'Generated directly from `ROUTES` / `ROUTE_MANIFEST` in `outpost/src/worker.js` and `outpost/functions/utils/v1RouteCatalog.js`.',
    '',
    `- **Canonical Prefix**: \`/outpost/api/v1/*\` (emits \`X-Outpost-Api-Version: 1\`)`,
    `- **Legacy Alias Prefix**: \`/outpost/api/*\` (emits \`X-Outpost-Api-Version: 1\` and \`X-Outpost-Api-Alias: legacy\`)`,
    `- **Total Routes**: ${rows.length}`,
    '- **Muse Auth Header**: `X-Muse-Api-Key: <key>` (owner-scoped across all `session` and `bearer_or_secret` routes; `session_admin` routes are cookie-only)',
    '- **Strict Validation**: Write endpoints (`POST /v1/items`, `PUT /v1/items/:id`, `POST /v1/items/:id/duplicate`, `POST /v1/sales`, `PUT /v1/sales/:id`, `POST /v1/items/:id/ebay/relist`) return HTTP `400` naming any unknown or disallowed field.',
    '- **End-Listing Note**: No standalone `end-listing` route exists in the Outpost route table; listings are ended in eBay Seller Hub or transitioned via Sale/Relist flows.',
    '',
    '| Group | Method | v1 Path | Auth Scope | Payload / Query | Audit Behavior | Summary |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
  ];

  for (const r of rows) {
    const esc = (v) => String(v || '').replace(/\|/g, '\\|');
    lines.push(`| ${esc(r.group)} | \`${r.method}\` | \`${r.v1Path}\` | ${esc(r.auth)} | \`${esc(r.payload)}\` | ${esc(r.audit)} | ${esc(r.summary)} |`);
  }

  lines.push('');
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const md = buildV1ApiReferenceMarkdown();
  fs.writeFileSync(OUT_PATH, md, 'utf8');
  console.log(`Generated ${OUT_PATH} (${ROUTE_MANIFEST.length} routes).`);
}
