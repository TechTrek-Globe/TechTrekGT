/**
 * Finance OS MUSE API router + dispatch.
 * Handles auth, read/write rate limiting, budget loading, and route matching.
 * GET /api/health is NOT routed here (it is an unauthenticated flat route in src/worker.js).
 */
import { validateMuseApiKey, setMuseAuthPayload } from './auth.js';
import { enforceRateLimit } from '../../utils/rateLimit.js';
import { fail, toPublicUser } from '../../utils/auth.js';
import * as handlers from './handlers.js';

const ROUTES = [
  { method: 'GET', pattern: /^\/api\/dashboard$/, handler: 'handleDashboard' },
  { method: 'GET', pattern: /^\/api\/accounts$/, handler: 'handleAccounts' },
  { method: 'POST', pattern: /^\/api\/accounts\/([^/]+)\/ledger\/entries$/, handler: 'handleEntryCreate', keys: ['id'] },
  { method: 'GET', pattern: /^\/api\/accounts\/([^/]+)\/ledger$/, handler: 'handleAccountLedger', keys: ['id'] },
  { method: 'GET', pattern: /^\/api\/transactions$/, handler: 'handleTransactionsList' },
  { method: 'POST', pattern: /^\/api\/transactions$/, handler: 'handleTransactionCreate' },
  { method: 'POST', pattern: /^\/api\/transactions\/([^/]+)\/void$/, handler: 'handleTransactionVoid', keys: ['id'] },
  { method: 'GET', pattern: /^\/api\/transactions\/([^/]+)$/, handler: 'handleTransactionGet', keys: ['id'] },
  { method: 'PATCH', pattern: /^\/api\/transactions\/([^/]+)$/, handler: 'handleTransactionPatch', keys: ['id'] },
  { method: 'PATCH', pattern: /^\/api\/ledger\/entries\/([^/]+)$/, handler: 'handleEntryPatch', keys: ['id'] },
  { method: 'GET', pattern: /^\/api\/bills$/, handler: 'handleBills' },
  { method: 'GET', pattern: /^\/api\/loans\/([^/]+)\/amortization$/, handler: 'handleLoanAmortization', keys: ['id'] },
  { method: 'GET', pattern: /^\/api\/reconcile$/, handler: 'handleReconcile' },
  { method: 'GET', pattern: /^\/api\/audit$/, handler: 'handleAuditList' }
];

const MUSE_PATH_PREFIXES = [
  '/api/dashboard', '/api/accounts', '/api/transactions', '/api/bills',
  '/api/loans', '/api/reconcile', '/api/audit', '/api/ledger'
];

export function isMuseApiPath(path) {
  return MUSE_PATH_PREFIXES.some(p => path === p || path.startsWith(p + '/'));
}

function matchRoute(method, path) {
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (m) {
      const params = {};
      if (r.keys) {
        for (let i = 0; i < r.keys.length; i++) {
          params[r.keys[i]] = m[i + 1];
        }
      }
      return { handler: r.handler, params };
    }
  }
  return null;
}

export async function handleMuseRequest(context) {
  const { request, env, requestId } = context;
  const url = new URL(request.url);
  const path = url.pathname.startsWith('/finance/api/') ? url.pathname.slice('/finance'.length) : url.pathname;
  const method = request.method.toUpperCase();

  const route = matchRoute(method, path);
  if (!route) return fail('NOT_FOUND', 404, 'Endpoint not found', requestId);

  const auth = await validateMuseApiKey(request, env);
  if (auth.status === 'none') return fail('UNAUTHORIZED', 401, 'Unauthorized: Muse API key required', requestId);
  if (auth.status === 'error') return auth.response;
  const user = auth.user;
  const fingerprint = auth.fingerprint;
  setMuseAuthPayload(request, {
    payload: user,
    user: toPublicUser(user, { id: user.userId })
  });

  const isWrite = method === 'POST' || method === 'PATCH';
  const limited = await enforceRateLimit(context, isWrite ? 'muse-write' : 'muse-read', isWrite ? 60 : 300, 60, fingerprint);
  if (limited) return limited;

  const ledgerId = user.userId;
  const { budget, version, notFound } = await handlers.loadBudget(env, ledgerId);
  if (notFound || !budget) return fail('NOT_FOUND', 404, 'No budget found for this ledger', requestId);

  const ctx = {
    request, env, url, ledgerId, budget, version: Number(version || 0), user, fingerprint,
    params: route.params || {}, query: url.searchParams
  };

  try {
    return await handlers[route.handler](ctx);
  } catch (err) {
    console.error('[muse] handler error:', err && err.stack ? err.stack : err);
    return fail('INTERNAL_ERROR', 500, 'An internal error occurred.', requestId);
  }
}
