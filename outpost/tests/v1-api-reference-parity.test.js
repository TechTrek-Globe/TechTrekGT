import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ROUTE_MANIFEST } from '../src/worker.js';
import { V1_ROUTE_CATALOG } from '../functions/utils/v1RouteCatalog.js';
import { buildV1ApiReferenceMarkdown } from '../scripts/generate-v1-api-reference.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Gap 11: Route-Table-Driven v1 API Reference Parity', () => {
  it('covers 100% of ROUTE_MANIFEST in V1_ROUTE_CATALOG with zero missing or orphaned routes', () => {
    const manifestKeys = new Set(ROUTE_MANIFEST.map(r => `${r.method} ${r.pattern}`));
    const catalogKeys = new Set(Object.keys(V1_ROUTE_CATALOG));

    const missing = [...manifestKeys].filter(k => !catalogKeys.has(k));
    const orphaned = [...catalogKeys].filter(k => !manifestKeys.has(k));

    assert.deepEqual(missing, [], `Routes missing from V1_ROUTE_CATALOG: ${missing.join(', ')}`);
    assert.deepEqual(orphaned, [], `Orphaned routes in V1_ROUTE_CATALOG: ${orphaned.join(', ')}`);
  });

  it('matches committed outpost/docs/v1-api-reference.md exactly', () => {
    const generated = buildV1ApiReferenceMarkdown();
    const committed = fs.readFileSync(path.join(__dirname, '../docs/v1-api-reference.md'), 'utf8');
    assert.equal(committed, generated);
  });
});
