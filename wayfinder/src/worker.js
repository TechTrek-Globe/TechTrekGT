// TechTrek Wayfinder Worker
// - Routes /api/auth/* to auth handlers (shared JWT with Finance/Outpost)
// - Routes /api/wayfinder/* to wayfinder API handlers (auth required)
// - Serves SPA assets for all other paths

import { authenticateRequest, buildClearCookieHeader, setMuseAuthPayload, getMuseAuthPayload, timingSafeEqualString } from '../functions/utils/auth.js';
import { onRequestPost as loginHandler }  from '../functions/api/auth/login.js';
import { onRequestPost as logoutHandler } from '../functions/api/auth/logout.js';
import { onRequestGet  as meHandler }     from '../functions/api/auth/me.js';
import { onRequestPost as registerHandler } from '../functions/api/auth/register.js';
import { onRequestPost as forgotPasswordHandler } from '../functions/api/auth/forgot-password.js';
import { onRequestPost as resetPasswordHandler } from '../functions/api/auth/reset-password.js';
import { onRequestPost as securityQuestionHandler } from '../functions/api/auth/security-question.js';
import { onRequestPost as verifyEmailHandler } from '../functions/api/auth/verify-email.js';
import { onRequestPost as resendVerificationHandler } from '../functions/api/auth/resend-verification.js';
import { onRequestPost as deleteAccountHandler } from '../functions/api/auth/delete-account.js';
import { handleJourneys }   from '../functions/api/wayfinder/journeys.js';
import { handleItinerary }  from '../functions/api/wayfinder/itinerary.js';
import { handleAccommodations } from '../functions/api/wayfinder/accommodations.js';
import { handleDocuments }  from '../functions/api/wayfinder/documents.js';
import { handleImportJobs } from '../functions/api/wayfinder/import-jobs.js';
import { handleBudget }       from '../functions/api/wayfinder/budget.js';
import { handleExchangeRate }  from '../functions/api/wayfinder/exchange-rate.js';
import { handleWeather }       from '../functions/api/wayfinder/weather.js';
import { handleEmailInboxes }  from '../functions/api/wayfinder/email-inboxes.js';
import { handlePacking }       from '../functions/api/wayfinder/packing.js';
import { handleCalendarExport, handleCalendarFeed, handleCalendarToken } from '../functions/api/wayfinder/calendar.js';
import { handleExpenses }      from '../functions/api/wayfinder/expenses.js';
import { handleInboundEmail }  from '../functions/api/wayfinder/email-worker.js';
import { handleAdmin }         from '../functions/api/wayfinder/admin.js';
import { handleAgendaShares } from '../functions/api/wayfinder/agenda-shares.js';
import { handleBookmarks }    from '../functions/api/wayfinder/bookmarks.js';

const ALLOWED_ORIGINS = [
  'https://techtrekgt.com',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
];

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : 'https://techtrekgt.com';
  return {
    'Access-Control-Allow-Origin':      allowed,
    'Access-Control-Allow-Methods':     'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':     'Content-Type, Authorization, X-Idempotency-Key, X-Muse-Api-Key',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age':           '86400',
    'Vary':                             'Origin',
  };
}

function addSecurityHeaders(response, isLocal = false) {
  const h = new Headers(response.headers);
  if (!isLocal) {
    h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    h.set('Content-Security-Policy', [
      "default-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
      "connect-src 'self' https://techtrekgt.com https://challenges.cloudflare.com",
      "img-src 'self' data: blob: https://fonts.gstatic.com https://www.transparenttextures.com https://challenges.cloudflare.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      "frame-src 'self' https://challenges.cloudflare.com https://www.youtube-nocookie.com https://www.youtube.com https://www.openstreetmap.org blob: data:",
      "child-src 'self' https://challenges.cloudflare.com blob: data:",
      "object-src 'self' blob: data:",
      "frame-ancestors 'self'",
      "form-action 'self'",
      "base-uri 'self'",
    ].join('; '));
  }
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'SAMEORIGIN');
  h.set('X-XSS-Protection', '0');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

  const ct = h.get('content-type') || '';
  if (ct.includes('text/html')) {
    h.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    h.set('Pragma', 'no-cache');
    h.set('Expires', '0');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h });
}

function withAssetCacheHeaders(response, subPath) {
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('text/html') || (!response.ok && response.status !== 304)) {
    return response;
  }
  const h = new Headers(response.headers);
  if (subPath.startsWith('/assets/')) {
    h.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (
    subPath.startsWith('/Poland-2026/images/') ||
    /^\/(?:favicon|icon-|apple-touch-icon|manifest|robots\.txt)/.test(subPath)
  ) {
    h.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: h,
  });
}

function applyResponseHeaders(response, origin, isLocal, includeCors = false) {
  const secResp = addSecurityHeaders(response, isLocal);
  const h = new Headers(secResp.headers);
  if (includeCors) {
    for (const [key, val] of Object.entries(corsHeaders(origin))) {
      h.set(key, val);
    }
  } else if (!(h.get('cache-control') || '').includes('public')) {
    h.set('Vary', 'Origin');
  }
  return new Response(secResp.body, {
    status: secResp.status,
    statusText: secResp.statusText,
    headers: h,
  });
}

function isJwtShape(token) {
  return typeof token === 'string' && token.split('.').length === 3;
}

async function resolveMuseUser(env) {
  if (!env?.DB) {
    return new Response(JSON.stringify({ error: 'Server misconfiguration: missing DB binding' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const ownerId = (env.MUSE_OWNER_USER_ID || '').trim();
  let dbUser = null;
  try {
    dbUser = await env.DB.prepare(
      'SELECT id, email, name, role, is_admin, api_key_enabled, status FROM users WHERE id = ?'
    ).bind(ownerId).first();
  } catch (dbErr) {
    console.error('[worker][muse] D1 read error:', dbErr?.message || dbErr);
    return new Response(JSON.stringify({ error: 'Database service unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!dbUser) {
    return new Response(JSON.stringify({ error: 'Forbidden: Muse owner user not found' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const normalizedStatus = String(dbUser.status || 'active').toLowerCase();
  if (normalizedStatus === 'suspended' || normalizedStatus !== 'active') {
    return new Response(JSON.stringify({ error: 'Forbidden: Muse owner account is suspended' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const isAdmin = Boolean(dbUser.is_admin === 1 || dbUser.role === 'admin');
  return {
    userId: dbUser.id,
    email: dbUser.email,
    name: dbUser.name,
    role: dbUser.role || 'user',
    isAdmin,
    apiKeyEnabled: Boolean(dbUser.api_key_enabled === 1 || isAdmin),
  };
}

async function validateMuseApiKey(request, env) {
  const apiKeyHeader = (request.headers.get('X-Muse-Api-Key') || '').trim();
  const authHeader = (request.headers.get('Authorization') || '').trim();
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const hasMuseKeyHeader = apiKeyHeader.length > 0;
  const hasBearerToken = bearerToken.length > 0;

  if (!hasMuseKeyHeader && !hasBearerToken) return null;

  const cookieHeader = request.headers.get('Cookie') || '';
  const hasAuthTokenCookie = /(?:^|;\s*)auth_token=/.test(cookieHeader);
  if (hasAuthTokenCookie && (hasMuseKeyHeader || hasBearerToken)) {
    return new Response(JSON.stringify({
      error: 'Multiple credentials provided. Provide either a session cookie or a Muse API key, not both.',
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const museApiKey = (env?.MUSE_API_KEY || '').trim();
  const museConfigured = Boolean(museApiKey && (env?.MUSE_OWNER_USER_ID || '').trim());

  if (hasMuseKeyHeader) {
    if (!museConfigured) {
      return new Response(JSON.stringify({ error: 'Server misconfiguration: missing MUSE_API_KEY or MUSE_OWNER_USER_ID' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (!(await timingSafeEqualString(apiKeyHeader, museApiKey))) {
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid Muse API key' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return await resolveMuseUser(env);
  }

  if (hasBearerToken && !hasMuseKeyHeader) {
    if (museConfigured && (await timingSafeEqualString(bearerToken, museApiKey))) {
      return await resolveMuseUser(env);
    }
    if (isJwtShape(bearerToken)) {
      return null;
    }
    if (museConfigured) {
      return new Response(JSON.stringify({ error: 'Unauthorized: invalid Muse API key' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return null;
  }

  return null;
}

async function requireAuth(request, env) {
  const musePayload = getMuseAuthPayload(request);
  if (musePayload) {
    return { ok: true, payload: musePayload };
  }
  const auth = await authenticateRequest(request, env);
  if (!auth.ok) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth.clearCookie) {
      headers['Set-Cookie'] = buildClearCookieHeader();
    }
    return {
      ok: false,
      error: new Response(JSON.stringify({ error: auth.error }), {
        status: auth.status,
        headers,
      }),
    };
  }
  const dbUser = auth.dbUser;
  const isAdmin = dbUser ? Boolean(dbUser.is_admin === 1 || dbUser.role === 'admin') : Boolean(auth.payload.isAdmin);
  const payload = dbUser ? {
    ...auth.payload,
    userId: dbUser.id,
    email: dbUser.email,
    name: dbUser.name,
    role: dbUser.role || 'user',
    isAdmin,
    apiKeyEnabled: Boolean(dbUser.api_key_enabled === 1 || isAdmin),
  } : auth.payload;
  return { ok: true, payload };
}

export default {
  async fetch(request, env, ctx) {
    const url    = new URL(request.url);
    const path   = url.pathname;
    const method = request.method;
    const origin = request.headers.get('Origin') || '';
    const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || origin.includes('localhost') || origin.includes('127.0.0.1');

    // Normalize subpath /wayfinder or /wayfinder/ for API routing
    let apiPath = path;
    if (apiPath.startsWith('/wayfinder/api/')) {
      apiPath = apiPath.slice('/wayfinder'.length);
    } else if (apiPath === '/wayfinder/api') {
      apiPath = '/api';
    }
    const isApiRoute = apiPath.startsWith('/api/');

    if (method === 'OPTIONS') {
      return applyResponseHeaders(new Response(null, { status: 204 }), origin, isLocal, true);
    }

    const execute = async () => {

    // --- Public auth routes ---
    if (apiPath === '/api/auth/login'  && method === 'POST') return loginHandler({ request, env, ctx });
    if (apiPath === '/api/auth/logout' && method === 'POST') return logoutHandler({ request, env, ctx });
    if (apiPath === '/api/auth/me'     && method === 'GET')  return meHandler({ request, env, ctx });
    if (apiPath === '/api/auth/register' && method === 'POST') return registerHandler({ request, env, ctx });
    if (apiPath === '/api/auth/verify-email' && method === 'POST') return verifyEmailHandler({ request, env, ctx });
    if (apiPath === '/api/auth/resend-verification' && method === 'POST') return resendVerificationHandler({ request, env, ctx });
    if (apiPath === '/api/auth/forgot-password' && method === 'POST') return forgotPasswordHandler({ request, env, ctx });
    if (apiPath === '/api/auth/reset-password' && method === 'POST') return resetPasswordHandler({ request, env, ctx });
    if (apiPath === '/api/auth/security-question' && method === 'POST') return securityQuestionHandler({ request, env, ctx });
    if (apiPath === '/api/auth/delete-account' && method === 'POST') {
      const auth = await requireAuth(request, env);
      if (!auth.ok) return auth.error;
      return deleteAccountHandler({ request, env, ctx, user: auth.payload });
    }

    // --- Admin routes ---
    if (apiPath.startsWith('/api/admin/') || apiPath.startsWith('/api/wayfinder/admin/')) {
      const auth = await requireAuth(request, env);
      if (!auth.ok) return auth.error;
      const context = { request, env, ctx, user: auth.payload };
      return handleAdmin(context, url, method);
    }

    // --- Protected wayfinder API routes ---
    if (apiPath.startsWith('/api/wayfinder/')) {
      if (apiPath === '/api/wayfinder/exchange-rate' && method === 'GET') {
        return handleExchangeRate({ request, env, ctx }, url, method);
      }
      if (apiPath === '/api/wayfinder/weather' && method === 'GET') {
        return handleWeather({ request, env, ctx }, url, method);
      }
      if (apiPath === '/api/wayfinder/invites/verify' && method === 'GET') {
        return handleAgendaShares({ request, env, ctx, user: null }, url, method);
      }
      if (apiPath.startsWith('/api/wayfinder/calendar/feed/') && method === 'GET') {
        return handleCalendarFeed({ request, env, ctx }, url, method);
      }

      // Guardrail: never allow Muse API keys on Wayfinder admin routes (already dispatched above).
      if (!apiPath.startsWith('/api/wayfinder/admin/')) {
        const museResult = await validateMuseApiKey(request, env);
        if (museResult instanceof Response) return museResult;
        if (museResult) {
          setMuseAuthPayload(request, museResult);
        }
      }

      if (apiPath === '/api/wayfinder/calendar/export.ics' && method === 'GET') {
        const auth = await requireAuth(request, env);
        if (!auth.ok) return auth.error;
        const user = auth.payload;
        return handleCalendarExport({ request, env, ctx, user }, url, method);
      }
      const auth = await requireAuth(request, env);
      if (!auth.ok) return auth.error;

      const context = { request, env, ctx, user: auth.payload };

      if (apiPath.startsWith('/api/wayfinder/agendas') || apiPath.startsWith('/api/wayfinder/invites')) return handleAgendaShares(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/journeys'))    return handleJourneys(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/itinerary'))   return handleItinerary(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/accommodations')) return handleAccommodations(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/documents'))   return handleDocuments(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/import-jobs'))   return handleImportJobs(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/budget'))         return handleBudget(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/email-inboxes'))  return handleEmailInboxes(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/packing'))        return handlePacking(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/expenses'))       return handleExpenses(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/calendar'))       return handleCalendarToken(context, url, method);
      if (apiPath.startsWith('/api/wayfinder/bookmarks'))      return handleBookmarks(context, url, method);

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // --- Serve SPA assets ---
    let assetReq = request;
    let subPath = path;
    if (path === '/wayfinder' || path.startsWith('/wayfinder/')) {
      const assetUrl = new URL(request.url);
      subPath = path.slice('/wayfinder'.length) || '/';
      assetUrl.pathname = subPath;
      assetReq = new Request(assetUrl.toString(), request);
    }
    const assetRes = await env.ASSETS.fetch(assetReq);
    return withAssetCacheHeaders(assetRes, subPath);
    };

    try {
      const response = await execute();
      return applyResponseHeaders(response, origin, isLocal, isApiRoute);
    } catch (err) {
      console.error('[worker] Unhandled request error:', err);
      const errResp = new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
      return applyResponseHeaders(errResp, origin, isLocal, isApiRoute);
    }
  },

  // Cloudflare Email Routing handler
  // Receives inbound emails at TT<token>.<journey_slug>@techtrekgt.com
  async email(message, env, ctx) {
    return handleInboundEmail(message, env);
  },
};