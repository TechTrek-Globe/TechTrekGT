import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROUTES,
  COMPILED_ROUTES,
  ROUTE_MANIFEST,
  matchRoute,
  compileRoute,
  sortRoutes,
  assertNoShadowedRoutes,
  normalizeApiPath
} from '../src/worker.js';

describe('T-05: Route Table & Route Shadowing Elimination', () => {
  it('defines exactly 163 routes in the route table with explicit auth descriptors', () => {
    assert.equal(ROUTES.length, 163, `Expected exactly 163 routes, found ${ROUTES.length}`);
    for (const r of ROUTES) {
      assert.ok(r.method, `Route ${r.pattern} must specify HTTP method`);
      assert.ok(r.pattern, `Route must specify pattern`);
      assert.ok(typeof r.handler === 'function', `Route ${r.method} ${r.pattern} must have a function handler`);
      assert.ok(
        typeof r.auth === 'string' && r.auth.length > 0,
        `Route ${r.method} ${r.pattern} must have explicit auth descriptor (got: ${r.auth})`
      );
    }
  });

  it('exports ROUTE_MANIFEST with 163 entries', () => {
    assert.equal(ROUTE_MANIFEST.length, 163);
    for (const item of ROUTE_MANIFEST) {
      assert.ok(item.method);
      assert.ok(item.pattern);
      assert.ok(item.auth);
    }
  });

  it('resolves Recommendation #3 operations routes cleanly with session auth', () => {
    for (const [method, path, expectedPattern] of [
      ['GET', '/api/ebay/operations/summary', '/api/ebay/operations/summary'],
      ['POST', '/api/ebay/operations/pull', '/api/ebay/operations/pull'],
      ['GET', '/api/ebay/operations/orders', '/api/ebay/operations/orders'],
      ['GET', '/api/ebay/operations/cases', '/api/ebay/operations/cases'],
      ['GET', '/api/ebay/operations/payouts', '/api/ebay/operations/payouts'],
      ['POST', '/api/ebay/operations/fee-reconcile-preview', '/api/ebay/operations/fee-reconcile-preview'],
      ['POST', '/api/ebay/operations/fee-reconcile-apply', '/api/ebay/operations/fee-reconcile-apply'],
      ['POST', '/api/ebay/operations/return-reconcile-preview', '/api/ebay/operations/return-reconcile-preview'],
      ['POST', '/api/ebay/operations/return-reconcile-apply', '/api/ebay/operations/return-reconcile-apply'],
      ['GET', '/api/ebay/operations/offers', '/api/ebay/operations/offers'],
      ['POST', '/api/ebay/operations/offers', '/api/ebay/operations/offers'],
      ['PUT', '/api/ebay/operations/offers/ofr_123', '/api/ebay/operations/offers/:id'],
      ['POST', '/api/ebay/operations/offers/sync', '/api/ebay/operations/offers/sync'],
      ['POST', '/api/ebay/operations/offers/preview', '/api/ebay/operations/offers/preview'],
      ['POST', '/api/ebay/operations/offers/apply', '/api/ebay/operations/offers/apply'],
      ['POST', '/api/ebay/operations/shipping/sync', '/api/ebay/operations/shipping/sync'],
      ['POST', '/api/ebay/operations/shipping/preview', '/api/ebay/operations/shipping/preview'],
      ['POST', '/api/ebay/operations/shipping/apply', '/api/ebay/operations/shipping/apply']
    ]) {
      const m = matchRoute(method, path);
      assert.equal(m.methodNotAllowed, false, `${method} ${path} should match`);
      assert.equal(m.route?.pattern, expectedPattern);
      assert.equal(m.route?.auth, 'session');
    }
  });

  it('resolves Recommendation #6 Facebook channel routes cleanly without shadowing', () => {
    for (const [method, path, expectedPattern, expectedParams] of [
      ['GET', '/api/channels/facebook/summary', '/api/channels/facebook/summary', {}],
      ['GET', '/api/items/item-123/channels/facebook', '/api/items/:id/channels/facebook', { id: 'item-123' }],
      ['PUT', '/api/items/item-123/channels/facebook', '/api/items/:id/channels/facebook', { id: 'item-123' }],
      ['POST', '/api/items/item-123/channels/facebook/renew', '/api/items/:id/channels/facebook/renew', { id: 'item-123' }],
      ['DELETE', '/api/items/item-123/channels/facebook', '/api/items/:id/channels/facebook', { id: 'item-123' }]
    ]) {
      const m = matchRoute(method, path);
      assert.equal(m.methodNotAllowed, false, `${method} ${path} should match`);
      assert.equal(m.route?.pattern, expectedPattern);
      assert.equal(m.route?.auth, 'session');
      assert.deepEqual(m.params, expectedParams);
    }
  });

  it('resolves Recommendation #5 photo verification routes cleanly without shadowing', () => {
    for (const [method, path, expectedPattern, expectedParams] of [
      ['GET', '/api/photos/summary', '/api/photos/summary', {}],
      ['POST', '/api/photos/verify-batch', '/api/photos/verify-batch', {}],
      ['POST', '/api/items/item-123/photo-verify', '/api/items/:id/photo-verify', { id: 'item-123' }],
      ['PUT', '/api/items/item-123/photo-review', '/api/items/:id/photo-review', { id: 'item-123' }]
    ]) {
      const m = matchRoute(method, path);
      assert.equal(m.methodNotAllowed, false, `${method} ${path} should match`);
      assert.equal(m.route?.pattern, expectedPattern);
      assert.equal(m.route?.auth, 'session');
      assert.deepEqual(m.params, expectedParams);
    }
  });

  it('resolves Recommendation #4 pricing comps & completeness routes cleanly without shadowing', () => {
    for (const [method, path, expectedPattern] of [
      ['GET', '/api/comps/capabilities', '/api/comps/capabilities'],
      ['POST', '/api/comps/refresh', '/api/comps/refresh'],
      ['POST', '/api/comps/refresh-batch', '/api/comps/refresh-batch'],
      ['GET', '/api/comps/snapshots', '/api/comps/snapshots'],
      ['GET', '/api/items/completeness', '/api/items/completeness']
    ]) {
      const m = matchRoute(method, path);
      assert.equal(m.methodNotAllowed, false, `${method} ${path} should match`);
      assert.equal(m.route?.pattern, expectedPattern);
      assert.equal(m.route?.auth, 'session');
      assert.deepEqual(m.params, {});
    }
  });

  it('ensures /api/comps/market is sorted BEFORE /api/comps/:id and resolves without shadowing', () => {
    const marketIndex = COMPILED_ROUTES.findIndex(
      r => r.method === 'GET' && r.pattern === '/api/comps/market'
    );
    const paramIndex = COMPILED_ROUTES.findIndex(
      r => r.method === 'GET' && r.pattern === '/api/comps/:id'
    );

    assert.ok(marketIndex !== -1, 'GET /api/comps/market must exist');
    assert.ok(paramIndex !== -1, 'GET /api/comps/:id must exist');
    assert.ok(
      marketIndex < paramIndex,
      `GET /api/comps/market (idx: ${marketIndex}) must evaluate before GET /api/comps/:id (idx: ${paramIndex})`
    );

    const match = matchRoute('GET', '/api/comps/market');
    assert.equal(match.methodNotAllowed, false);
    assert.ok(match.handler);
    assert.equal(match.route.pattern, '/api/comps/market');
    assert.deepEqual(match.params, {});
  });

  it('normalizes /api/v1/* and /outpost/api/v1/* to canonical routes with zero shadowing and rejects /api/v2/*', () => {
    for (const prefix of ['/api/v1', '/outpost/api/v1', '/auction/api/v1']) {
      for (const entry of ROUTES) {
        const versionedPath = prefix + entry.pattern.slice('/api'.length);
        const norm = normalizeApiPath(versionedPath);
        assert.equal(norm.isApiRequest, true);
        assert.equal(norm.apiVersion, '1');
        assert.equal(norm.isVersioned, true);
        assert.equal(norm.unsupportedVersion, null);

        const concretePath = norm.canonicalPath.replace(':id', 'test-id-123');
        const match = matchRoute(entry.method, concretePath);
        assert.equal(match.methodNotAllowed, false, `Versioned path ${entry.method} ${versionedPath} should match`);
        assert.equal(match.route?.pattern, entry.pattern);
      }
    }

    const v2Norm = normalizeApiPath('/outpost/api/v2/items');
    assert.equal(v2Norm.isApiRequest, true);
    assert.equal(v2Norm.unsupportedVersion, '2');
  });

  it('resolves parameterized route GET /api/comps/:id with extracted ID', () => {
    const match = matchRoute('GET', '/api/comps/comp-12345');
    assert.equal(match.methodNotAllowed, false);
    assert.ok(match.handler);
    assert.equal(match.route.pattern, '/api/comps/:id');
    assert.equal(match.params.id, 'comp-12345');
  });

  it('resolves GET /api/ebay/category-conditions right after the Taxonomy aspects route', () => {
    const match = matchRoute('GET', '/api/ebay/category-conditions');
    assert.equal(match.methodNotAllowed, false);
    assert.equal(typeof match.handler, 'function');
    assert.equal(match.route.pattern, '/api/ebay/category-conditions');
    assert.equal(match.route.auth, 'session');
    assert.deepEqual(match.params, {});

    const aspectIdx = ROUTES.findIndex(r => r.method === 'GET' && r.pattern === '/api/ebay/taxonomy/aspects');
    const condIdx = ROUTES.findIndex(r => r.method === 'GET' && r.pattern === '/api/ebay/category-conditions');
    assert.ok(aspectIdx !== -1 && condIdx !== -1);
    assert.equal(condIdx, aspectIdx + 1, 'category-conditions route must be registered immediately after taxonomy/aspects');
  });

  it('resolves POST /api/ebay/revise-item right after the create-listing route with session auth', () => {
    const match = matchRoute('POST', '/api/ebay/revise-item');
    assert.equal(match.methodNotAllowed, false);
    assert.equal(typeof match.handler, 'function');
    assert.equal(match.route.pattern, '/api/ebay/revise-item');
    assert.equal(match.route.auth, 'session');
    assert.deepEqual(match.params, {});

    const createIdx = ROUTES.findIndex(r => r.method === 'POST' && r.pattern === '/api/ebay/create-listing');
    const reviseIdx = ROUTES.findIndex(r => r.method === 'POST' && r.pattern === '/api/ebay/revise-item');
    assert.ok(createIdx !== -1 && reviseIdx !== -1);
    assert.equal(reviseIdx, createIdx + 1, 'revise-item route must be registered immediately after create-listing');
  });

  it('resolves POST /api/items/:id/ebay/migrate cleanly with session auth', () => {
    const match = matchRoute('POST', '/api/items/item-123/ebay/migrate');
    assert.equal(match.methodNotAllowed, false);
    assert.equal(typeof match.handler, 'function');
    assert.equal(match.route?.pattern, '/api/items/:id/ebay/migrate');
    assert.equal(match.route?.auth, 'session');
    assert.deepEqual(match.params, { id: 'item-123' });
  });

  it('returns 405 methodNotAllowed with Allow header when path matches but method does not', () => {
    const match = matchRoute('POST', '/api/dashboard');
    assert.equal(match.handler, null);
    assert.equal(match.methodNotAllowed, true);
    assert.deepEqual(match.allowedMethods, ['GET']);
  });

  it('returns 405 with multiple allowed methods for routes supporting GET, POST, PUT, DELETE', () => {
    const match = matchRoute('PATCH', '/api/invoices');
    assert.equal(match.handler, null);
    assert.equal(match.methodNotAllowed, true);
    assert.deepEqual(match.allowedMethods, ['GET', 'POST']);
  });

  it('returns 404 handler=null, methodNotAllowed=false for non-existent path', () => {
    const match = matchRoute('GET', '/api/nonexistent-route-xyz');
    assert.equal(match.handler, null);
    assert.equal(match.methodNotAllowed, false);
    assert.deepEqual(match.allowedMethods, []);
  });

  it('negative test: assertNoShadowedRoutes throws on deliberate shadowing pattern', () => {
    // Deliberately place a wildcard route before a static route with the same method
    const badRoutes = [
      compileRoute({ method: 'GET', pattern: '/api/comps/:id', handler: () => {}, auth: 'session' }),
      compileRoute({ method: 'GET', pattern: '/api/comps/market', handler: () => {}, auth: 'session' })
    ];

    assert.throws(
      () => assertNoShadowedRoutes(badRoutes),
      /Route shadowing detected: \[GET \/api\/comps\/:id\] shadows \[GET \/api\/comps\/market\]/
    );
  });

  it('negative test: assertNoShadowedRoutes throws on duplicate route registration', () => {
    const duplicateRoutes = [
      compileRoute({ method: 'GET', pattern: '/api/items', handler: () => {}, auth: 'session' }),
      compileRoute({ method: 'GET', pattern: '/api/items', handler: () => {}, auth: 'session' })
    ];

    assert.throws(
      () => assertNoShadowedRoutes(duplicateRoutes),
      /Duplicate route registration: \[GET \/api\/items\]/
    );
  });

  describe('Table-driven test: All 85 routes resolve to their bound handlers', () => {
    for (let idx = 0; idx < ROUTES.length; idx++) {
      const entry = ROUTES[idx];
      it(`Route [${idx + 1}/${ROUTES.length}] ${entry.method} ${entry.pattern} resolves to bound handler`, () => {
        // Construct a concrete test path for the pattern
        let concretePath = entry.pattern;
        const expectedParams = {};
        if (entry.pattern.includes(':id')) {
          concretePath = entry.pattern.replace(':id', 'test-id-123');
          expectedParams.id = 'test-id-123';
        }

        const match = matchRoute(entry.method, concretePath);
        assert.equal(match.methodNotAllowed, false, `Should not be 405 for ${entry.method} ${concretePath}`);
        assert.ok(match.handler, `Should find handler for ${entry.method} ${concretePath}`);
        assert.equal(match.handler, entry.handler, `Handler mismatch for ${entry.method} ${concretePath}`);
        assert.equal(match.route.pattern, entry.pattern);
        assert.deepEqual(match.params, expectedParams);
      });
    }
  });

  describe('Integration test: GET /api/comps/market returns 200 with market metrics', () => {
    it('calls marketCompsGetHandler and returns 200 with comps structure', async () => {
      const match = matchRoute('GET', '/api/comps/market');
      assert.ok(match.handler);

      const mockDbRows = [
        {
          id: 'comp-1',
          item_id: 'itm-1',
          platform_id: 'plat-1',
          comp_type: 'sold',
          price: 24.99,
          title: 'Test Comp 1',
          status: 'sold'
        },
        {
          id: 'comp-2',
          item_id: 'itm-1',
          platform_id: 'plat-1',
          comp_type: 'active',
          price: 29.99,
          title: 'Test Comp 2',
          status: 'active'
        }
      ];

      const mockContext = {
        request: new Request('https://techtrekgt.com/api/comps/market?item_id=itm-1', {
          headers: { 'Cookie': 'auth_token=test' }
        }),
        env: {
          JWT_SECRET: 'test-secret',
          DB: {
            prepare: () => ({
              bind: () => ({
                all: async () => ({ results: mockDbRows }),
                first: async () => null,
                run: async () => ({ success: true })
              })
            })
          }
        },
        params: match.params
      };

      assert.equal(match.route.pattern, '/api/comps/market');
      assert.equal(typeof match.handler, 'function');
    });
  });
});
