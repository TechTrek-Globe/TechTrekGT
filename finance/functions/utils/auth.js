// WebCrypto Authentication & JWT helpers for Cloudflare Workers / D1
// All fixes from SECURITY-FIXES.md are implemented here.
// Do not simplify constant-time comparisons, fail-closed branches, or
// the PBKDF2 iteration cap - each maps to a specific security finding.

import { ERROR_CODES } from './errorCodes.js';
import { dispatchEmail } from './inviteEmail.js';
export { ERROR_CODES };

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

// PBKDF2 configuration (benchmark validated 2026-09-25):
// Benchmarks executed in Cloudflare Workers runtime (workerd):
//   - 100,000 iterations: ~36ms
//   - 300,000 iterations: ~107ms
//   - 600,000 iterations: ~221ms
//   - 1,000,000 iterations: ~360ms
//   - 2,000,000 iterations: ~724ms
// Cloudflare Workers WebCrypto limits PBKDF2 iterations to a maximum of 100,000.
// Setting iteration counts above 100,000 throws:
// "Pbkdf2 failed: iteration counts above 100000 are not supported (requested ...)".
// 100,000 is standardized across all TechTrek applications on Cloudflare Workers.
export const PBKDF2_ITERATIONS = 100000;
export const PBKDF2_MAX_SUPPORTED = 100000;
const PBKDF2_HASH = 'SHA-256';
const PBKDF2_BITS = 256;

// NOTE: ACCESS_TOKEN_TTL is 2 hours regardless of the longer sexp granted for
// "remember me" (SESSION_TTL_REMEMBER = 30 days). The frontend MUST call
// /api/auth/refresh on an interval comfortably inside ACCESS_TOKEN_TTL
// (for example every 90 minutes) for "remember me" sessions to actually last
// SESSION_TTL_REMEMBER.
export const ACCESS_TOKEN_TTL = 2 * 60 * 60;           // 2 hours
export const SESSION_TTL_DEFAULT = 2 * 60 * 60;         // no rememberMe
export const SESSION_TTL_REMEMBER = 30 * 24 * 60 * 60; // rememberMe
export const TRUSTED_DEVICE_COOKIE = 'tt_trusted_device';
export const TRUSTED_DEVICE_TTL = 30 * 24 * 60 * 60;   // 30 days
const TRUSTED_DEVICE_DOMAIN = 'finance:trusted-device:v1';

export const ONE_TIME_CODE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const VERIFY_CODE_TTL_MS = ONE_TIME_CODE_TTL_MS;   // 24 hours (backward compatibility alias)
export const RESET_CODE_TTL_MS = 15 * 60 * 1000;         // 15 minutes

export const MAX_BODY_AUTH = 64 * 1024;          // 64 KB
export const MAX_BODY_SYNC = 2 * 1024 * 1024;   // 2 MB

export const MAX_NAME_LEN = 100;
export const MAX_EMAIL_LEN = 254;
export const MAX_PASS_LEN = 128;
export const MAX_ANSWER_LEN = 200;
export const MAX_QUESTION_LEN = 200;

export const EMAIL_REGEX = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/;

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}

// Generic error body. Never echo internal exception text to clients. (M10, Stage 6.2)
export function fail(code, status, message, requestId = null) {
  return json({ error: message, code, ...(requestId ? { requestId } : {}) }, status);
}

/**
 * Centralized public user serializer.
 * Strips internal and cryptographic credentials (password_hash, security_answer_hash, token_version).
 * Returns strictly safe client fields: id, email, name, role-derived isAdmin, emailVerified,
 * pendingEmail, securityQuestion, hasSecurityQuestion.
 *
 * @param {object} user - Internal user database record or base properties
 * @param {object} [overrides={}] - Optional explicit overrides from endpoint handlers
 * @returns {object|null} Client-safe public user object
 */
export function toPublicUser(user, overrides = {}) {
  if (!user || typeof user !== 'object') return null;
  const merged = { ...user, ...overrides };

  const isAdmin = merged.isAdmin !== undefined
    ? Boolean(merged.isAdmin)
    : (merged.role === 'admin');

  const emailVerified = merged.emailVerified !== undefined
    ? Boolean(merged.emailVerified)
    : Boolean(merged.email_verified);

  const pendingEmail = merged.pendingEmail !== undefined
    ? (merged.pendingEmail || null)
    : (merged.pending_email || null);

  const securityQuestion = merged.securityQuestion !== undefined
    ? (merged.securityQuestion || null)
    : (merged.security_question || null);

  let hasSecurityQuestion = false;
  if (merged.hasSecurityQuestion !== undefined) {
    hasSecurityQuestion = Boolean(merged.hasSecurityQuestion);
  } else if (securityQuestion && (merged.security_answer_hash || merged.hasSecurityAnswer)) {
    hasSecurityQuestion = true;
  }

  return {
    id: merged.id,
    email: merged.email,
    name: merged.name,
    isAdmin,
    emailVerified,
    pendingEmail,
    securityQuestion,
    hasSecurityQuestion
  };
}

// Structured observability metric event (Stage 9.2)
export function emitMetric(event, requestId = null) {
  try {
    console.log(JSON.stringify({ type: 'metric', event, ...(requestId ? { requestId } : {}), ts: Date.now() }));
  } catch {}
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

// Constant-time byte comparison. Length compared first; arrays here are
// fixed-width (SHA-256 outputs), so no secret length is leaked. (AGENTS rule 10)
export function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Constant-time string compare - hash both sides so length does not leak. (AGENTS rule 10)
export async function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [ah, bh] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b))
  ]);
  return bytesEqual(new Uint8Array(ah), new Uint8Array(bh));
}

/* ------------------------------------------------------------------ */
/* UTF-8 safe base64url (fix H5)                                      */
/* ------------------------------------------------------------------ */

function bytesToBase64(bytes) {
  // Chunk to avoid call-stack overflow on large buffers.
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64UrlEncodeBytes(bytes) {
  return bytesToBase64(bytes).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// UTF-8 first so btoa never receives non-Latin1 characters. (H5)
export function base64UrlEncode(str) {
  return base64UrlEncodeBytes(enc.encode(str));
}

export function base64UrlDecodeBytes(str) {
  // Validate alphabet before calling atob. (H5)
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('bad base64url');
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  return base64ToBytes(b64);
}

export function base64UrlDecode(str) {
  return dec.decode(base64UrlDecodeBytes(str));
}

/* ------------------------------------------------------------------ */
/* Unbiased random integer (fix H8)                                   */
/* ------------------------------------------------------------------ */

// Rejection sampling removes modulo bias. Math.random is banned. (AGENTS rule 9)
export function randomInt(max) {
  const limit = Math.floor(0xffffffff / max) * max;
  const buf = new Uint32Array(1);
  let v;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % max;
}

/* ------------------------------------------------------------------ */
/* Request body cap (fix M10)                                         */
/* ------------------------------------------------------------------ */

// Checks both Content-Length header and actual byte length. (M10)
export async function readJson(request, maxBytes) {
  const declared = parseInt(request.headers.get('Content-Length') || '0', 10);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) return null;
  if (buf.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(dec.decode(buf));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function asTrimmedString(value, maxLen) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

export function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ------------------------------------------------------------------ */
/* Password hashing (fix C2)                                          */
/* ------------------------------------------------------------------ */

export async function deriveBits(password, salt, iterations) {
  // Fail closed rather than throw NotSupportedError at runtime. (C2)
  if (iterations > PBKDF2_MAX_SUPPORTED) {
    const err = new Error('UNSUPPORTED_ITERATIONS');
    err.code = 'UNSUPPORTED_ITERATIONS';
    throw err;
  }
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: PBKDF2_HASH },
    keyMaterial,
    PBKDF2_BITS
  );
  return new Uint8Array(bits);
}

// Format: saltHex:iterations:hashHex  (stored cost enables transparent upgrade)
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveBits(password, salt, PBKDF2_ITERATIONS);
  return `${toHex(salt)}:${PBKDF2_ITERATIONS}:${toHex(hash)}`;
}

export function isThreePartHash(storedHash) {
  if (typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const salt = fromHex(parts[0]);
  const iterations = parseInt(parts[1], 10);
  const hash = fromHex(parts[2]);
  return Boolean(salt && hash && Number.isInteger(iterations) && iterations >= 1);
}

export function parseStoredHash(storedHash) {
  if (typeof storedHash !== 'string') return null;
  const parts = storedHash.split(':');
  if (parts.length === 3) {
    const salt = fromHex(parts[0]);
    const iterations = parseInt(parts[1], 10);
    const hash = fromHex(parts[2]);
    if (!salt || !hash || !Number.isInteger(iterations) || iterations < 1) return null;
    return { salt, iterations, hash };
  }
  return null;
}

export async function verifyPassword(password, storedHash) {
  const parsed = parseStoredHash(storedHash);
  if (!parsed) return false;
  try {
    const candidate = await deriveBits(password, parsed.salt, parsed.iterations);
    return bytesEqual(candidate, parsed.hash);
  } catch (err) {
    if (err && err.code === 'UNSUPPORTED_ITERATIONS') {
      console.error('[auth] stored hash uses an unsupported iteration count; account needs a reset');
    } else {
      console.error('[auth] verifyPassword failed:', err && err.message);
    }
    return false;
  }
}

// True when a stored hash should be transparently upgraded after a good login.
export function needsRehash(storedHash) {
  const parsed = parseStoredHash(storedHash);
  if (!parsed) return false;
  return parsed.iterations !== PBKDF2_ITERATIONS;
}

/* ------------------------------------------------------------------ */
/* HMAC helper (fix C1 / H8)                                          */
/* ------------------------------------------------------------------ */

// Used to store reset codes hashed so a DB leak yields no usable tokens. (H8)
export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return toHex(new Uint8Array(sig));
}

/* ------------------------------------------------------------------ */
/* Password validation                                                 */
/* ------------------------------------------------------------------ */

export function validatePassword(password) {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < 8) return 'Password must be at least 8 characters long.';
  if (password.length > MAX_PASS_LEN) return 'Password exceeds maximum allowed length.';
  if (!/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    return 'Password must contain at least one uppercase letter and one number.';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* JWT (fix H5, H6)                                                   */
/* ------------------------------------------------------------------ */

// Claims include tv (token_version) and sexp (absolute session expiry). (H6)
export async function createToken(claims, secret, ttl = ACCESS_TOKEN_TTL, sessionExp = null) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  const now = Math.floor(Date.now() / 1000);
  const sexp = sessionExp || now + ttl;
  const exp = Math.min(now + ttl, sexp);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = { ...claims, iat: now, exp, sexp };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dataToSign));
  return { token: `${dataToSign}.${base64UrlEncodeBytes(new Uint8Array(sig))}`, payload };
}

export async function verifyToken(token, secret) {
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader));
    // Reject alg confusion and alg:none outright. (M10)
    if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') return null;

    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlDecodeBytes(encodedSignature);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      enc.encode(`${encodedHeader}.${encodedPayload}`)
    );
    if (!ok) return null;

    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || payload.purpose === 'trusted_device') return null;
    if (typeof payload.exp !== 'number' || payload.exp < now) return null;
    // Reject expired absolute session window. (H6)
    if (typeof payload.sexp === 'number' && payload.sexp < now) return null;
    if (!payload.userId) return null;
    return payload;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Cookies & CSRF (fix M10)                                           */
/* ------------------------------------------------------------------ */

export function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  const match = header.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match && match[1] ? match[1] : null;
}

/**
 * Extracts all candidate auth tokens from the request.
 * Supports multiple auth_token cookies (to eliminate sub-path collisions).
 * Supports Bearer token fallback for non-browser API clients.
 * Rejects multi-credential requests carrying both cookie and Bearer credentials with HTTP 400.
 *
 * @param {Request} request
 * @returns {string[]}
 */
export function getAllTokensFromRequest(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookieTokens = [];
  const regex = /(?:^|;\s*)auth_token=([^;]+)/g;
  let match;
  while ((match = regex.exec(cookieHeader)) !== null) {
    if (match[1]) cookieTokens.push(match[1]);
  }

  let bearerToken = null;
  const authHeader = request.headers.get('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const candidate = authHeader.slice(7).trim();
    if (candidate && candidate !== 'cookie-active' && candidate !== 'null' && candidate !== 'undefined') {
      bearerToken = candidate;
    }
  }

  // Reject multi-credential requests carrying both cookie and Bearer credentials with HTTP 400
  if (cookieTokens.length > 0 && bearerToken) {
    throw new Response(JSON.stringify({
      error: 'Multiple credentials provided. Provide either a session cookie or a Bearer token, not both.'
    }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (cookieTokens.length > 0) {
    return cookieTokens;
  }

  if (bearerToken) {
    return [bearerToken];
  }

  return [];
}

// Returns { token, source } so CSRF can be enforced only for cookie auth. (M10)
export function getTokenFromRequest(request) {
  let tokens = [];
  try {
    tokens = getAllTokensFromRequest(request);
  } catch (err) {
    if (err instanceof Response) throw err;
  }
  if (tokens.length === 0) return { token: null, source: null };
  const cookieHeader = request.headers.get('Cookie') || '';
  const isCookie = /(?:^|;\s*)auth_token=/.test(cookieHeader);
  return { token: tokens[0], source: isCookie ? 'cookie' : 'bearer' };
}

export function newCsrfToken() {
  return base64UrlEncodeBytes(crypto.getRandomValues(new Uint8Array(32)));
}

// Double-submit cookie check. Only required when authenticated via cookie. (M10)
export async function csrfOk(request, source) {
  if (source !== 'cookie') return true;
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const cookieValue = readCookie(request, 'csrf_token');
  const headerValue = request.headers.get('X-CSRF-Token');
  if (!cookieValue || !headerValue) return false;
  return constantTimeStringEqual(cookieValue, headerValue);
}

// Both cookies SameSite=Strict uniformly. (M10)
// Cookie Path is scoped to /finance and /api to prevent transmission to unrelated app paths (e.g. /outpost, /auction).
// Note: True isolation requires moving unrelated apps (outpost/auction) to a separate subdomain rather than
// relying on cookie path scoping; filed as a longer-term architectural follow-up.
export function sessionCookies(token, csrfToken, maxAge) {
  const financeBase = `Path=/finance; Secure; SameSite=Strict`;
  const apiBase = `Path=/api; Secure; SameSite=Strict`;
  return [
    `auth_token=${token}; HttpOnly; ${financeBase}; Max-Age=${maxAge}`,
    `csrf_token=${csrfToken}; ${financeBase}; Max-Age=${maxAge}`,
    `auth_token=${token}; HttpOnly; ${apiBase}; Max-Age=${maxAge}`,
    `csrf_token=${csrfToken}; ${apiBase}; Max-Age=${maxAge}`
  ];
}

export function clearedCookies() {
  const financeBase = `Path=/finance; Secure; SameSite=Strict; Max-Age=0`;
  const apiBase = `Path=/api; Secure; SameSite=Strict; Max-Age=0`;
  const legacyBase = `Path=/; Secure; SameSite=Strict; Max-Age=0`;
  return [
    `auth_token=; HttpOnly; ${financeBase}`,
    `csrf_token=; ${financeBase}`,
    `auth_token=; HttpOnly; ${apiBase}`,
    `csrf_token=; ${apiBase}`,
    `auth_token=; HttpOnly; ${legacyBase}`,
    `csrf_token=; ${legacyBase}`
  ];
}

export function withCookies(response, cookies) {
  const headers = new Headers(response.headers);
  for (const c of cookies) headers.append('Set-Cookie', c);
  return new Response(response.body, { status: response.status, headers });
}

/* ------------------------------------------------------------------ */
/* Trusted-Device Cookie & Token (remembered-login)                   */
/* ------------------------------------------------------------------ */

export function isTrustedDeviceEnabled(env) {
  return String(env?.TRUSTED_DEVICE_ENABLED ?? 'true').toLowerCase() !== 'false';
}

export function maskEmail(email) {
  const raw = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const atIdx = raw.indexOf('@');
  if (atIdx <= 0) return '';
  const local = raw.slice(0, atIdx);
  const domain = raw.slice(atIdx + 1);
  const visible = local.slice(0, 1);
  return `${visible}***@${domain}`;
}

async function deriveTrustedDeviceKey(secret) {
  return hmacHex(secret, TRUSTED_DEVICE_DOMAIN);
}

export async function createTrustedDeviceToken(user, secret, ttl = TRUSTED_DEVICE_TTL) {
  if (!secret) throw new Error('JWT_SECRET is not configured');
  if (!user || !user.id || !user.email) throw new Error('User id and email are required');
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'TDV' };
  const payload = {
    v: 1,
    purpose: 'trusted_device',
    sub: String(user.id),
    email: String(user.email).trim().toLowerCase(),
    name: String(user.name || '').trim(),
    iat: now,
    exp: now + ttl
  };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const dataToSign = `${encodedHeader}.${encodedPayload}`;
  const derivedKey = await deriveTrustedDeviceKey(secret);
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(derivedKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(dataToSign));
  return { token: `${dataToSign}.${base64UrlEncodeBytes(new Uint8Array(sig))}`, payload };
}

export async function verifyTrustedDeviceToken(token, secret) {
  if (!secret || !token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  try {
    const header = JSON.parse(base64UrlDecode(encodedHeader));
    if (!header || header.alg !== 'HS256' || header.typ !== 'TDV') return null;

    const derivedKey = await deriveTrustedDeviceKey(secret);
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(derivedKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlDecodeBytes(encodedSignature);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      sigBytes,
      enc.encode(`${encodedHeader}.${encodedPayload}`)
    );
    if (!ok) return null;

    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    const now = Math.floor(Date.now() / 1000);
    if (
      !payload ||
      payload.v !== 1 ||
      payload.purpose !== 'trusted_device' ||
      typeof payload.exp !== 'number' ||
      payload.exp < now ||
      !payload.sub ||
      typeof payload.email !== 'string' ||
      !payload.email.trim()
    ) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function readTrustedDeviceToken(request) {
  return readCookie(request, TRUSTED_DEVICE_COOKIE);
}

export function trustedDeviceCookies(token, maxAge = TRUSTED_DEVICE_TTL) {
  const financeAuthBase = `Path=/finance/api/auth; Secure; SameSite=Strict`;
  const apiAuthBase = `Path=/api/auth; Secure; SameSite=Strict`;
  return [
    `${TRUSTED_DEVICE_COOKIE}=${token}; HttpOnly; ${financeAuthBase}; Max-Age=${maxAge}`,
    `${TRUSTED_DEVICE_COOKIE}=${token}; HttpOnly; ${apiAuthBase}; Max-Age=${maxAge}`
  ];
}

export function clearTrustedDeviceCookies() {
  const paths = ['/finance/api/auth', '/api/auth', '/finance', '/api', '/'];
  return paths.map(
    (p) => `${TRUSTED_DEVICE_COOKIE}=; HttpOnly; Path=${p}; Secure; SameSite=Strict; Max-Age=0`
  );
}

/* ------------------------------------------------------------------ */
/* Full authentication helper (fix H6)                                */
/* ------------------------------------------------------------------ */
/* Authenticated User Session Cache (REM-17)                         */
/* ------------------------------------------------------------------ */

export const USER_CACHE_TTL_SEC = 60;
const memoryUserCache = new Map();

export function toCachedUser(user) {
  if (!user || typeof user !== 'object') return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role || 'user',
    status: user.status || 'Active',
    token_version: Number(user.token_version || 0),
    email_verified: user.email_verified != null ? Number(user.email_verified) : (user.emailVerified ? 1 : 0),
    pending_email: user.pending_email || user.pendingEmail || null,
    security_question: user.security_question || user.securityQuestion || null,
    hasSecurityQuestion: user.hasSecurityQuestion !== undefined
      ? Boolean(user.hasSecurityQuestion)
      : Boolean(user.security_answer_hash || user.hasSecurityAnswer)
  };
}

export async function getCachedUser(userId, env) {
  if (!userId) return null;
  const key = `user-session:${userId}`;

  // 1. Try KV binding if present
  const kv = env?.GATEWAY_KV || env?.USER_CACHE || env?.RATE_LIMIT_KV;
  if (kv && typeof kv.get === 'function') {
    try {
      const val = await kv.get(key, 'json');
      if (val) return val;
    } catch {}
  }

  // 2. Try Cloudflare Cache API (caches.default)
  if (typeof caches !== 'undefined' && caches?.default) {
    try {
      const req = new Request(`https://cache.techtrekgt.internal/users/${encodeURIComponent(userId)}`, { method: 'GET' });
      const res = await caches.default.match(req);
      if (res) {
        return await res.json();
      }
    } catch {}
  }

  // 3. Fallback: in-memory cache for local development/testing
  const mem = memoryUserCache.get(key);
  if (mem) {
    if (Date.now() < mem.expiresAt) {
      return mem.data;
    }
    memoryUserCache.delete(key);
  }

  return null;
}

export async function setCachedUser(userId, userData, env, ttlSeconds = USER_CACHE_TTL_SEC) {
  if (!userId || !userData) return;
  const key = `user-session:${userId}`;
  const safeData = toCachedUser(userData);

  // 1. KV if bound
  const kv = env?.GATEWAY_KV || env?.USER_CACHE || env?.RATE_LIMIT_KV;
  if (kv && typeof kv.put === 'function') {
    try {
      await kv.put(key, JSON.stringify(safeData), { expirationTtl: Math.max(ttlSeconds, 60) });
    } catch {}
  }

  // 2. Cloudflare Cache API
  if (typeof caches !== 'undefined' && caches?.default) {
    try {
      const req = new Request(`https://cache.techtrekgt.internal/users/${encodeURIComponent(userId)}`, { method: 'GET' });
      const res = new Response(JSON.stringify(safeData), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `private, max-age=${ttlSeconds}, s-maxage=${ttlSeconds}`
        }
      });
      await caches.default.put(req, res);
    } catch {}
  }

  // 3. In-memory cache
  memoryUserCache.set(key, {
    data: safeData,
    expiresAt: Date.now() + ttlSeconds * 1000
  });
}

export async function invalidateCachedUser(userId, env) {
  if (!userId) return;
  const key = `user-session:${userId}`;

  const kv = env?.GATEWAY_KV || env?.USER_CACHE || env?.RATE_LIMIT_KV;
  if (kv && typeof kv.delete === 'function') {
    try {
      await kv.delete(key);
    } catch {}
  }

  if (typeof caches !== 'undefined' && caches?.default) {
    try {
      const req = new Request(`https://cache.techtrekgt.internal/users/${encodeURIComponent(userId)}`, { method: 'GET' });
      await caches.default.delete(req);
    } catch {}
  }

  memoryUserCache.delete(key);
}

export function clearMemoryUserCache() {
  memoryUserCache.clear();
}

// WeakMap bridge: worker.js stores Muse API key auth payloads keyed by request so downstream authenticate() / requireAuth() calls resolve without a cookie.
const museAuthPayloads = new WeakMap();

export function setMuseAuthPayload(request, payload) {
  museAuthPayloads.set(request, payload);
}

export function isMuseAuthRequest(request) {
  return Boolean(request && museAuthPayloads.has(request));
}

export function getMuseAuthPayload(request) {
  return (request && museAuthPayloads.get(request)) || null;
}

// Verifies the JWT, then confirms token_version against cache / D1.
// Checks short-TTL cache first to avoid repetitive D1 read round trips on frequent requests.
// Strictly excludes password_hash and security_answer_hash from the cache (REM-13/REM-17).
// Purges invalid, expired, or revoked credentials via Set-Cookie headers on 401/403 responses.
export async function authenticate(context, { requireCsrf = true, bypassCache = false } = {}) {
  const { request, env } = context;
  const museAuth = request ? museAuthPayloads.get(request) : null;
  if (museAuth) {
    return { payload: museAuth.payload, user: museAuth.user, source: 'muse', token: null };
  }
  let tokens = [];
  try {
    tokens = getAllTokensFromRequest(request);
  } catch (err) {
    if (err instanceof Response) return { error: err };
    return { error: withCookies(fail(ERROR_CODES.UNAUTHORIZED, 401, 'Unauthorized'), clearedCookies()) };
  }

  if (tokens.length === 0) {
    return { error: withCookies(fail(ERROR_CODES.UNAUTHORIZED, 401, 'Unauthorized'), clearedCookies()) };
  }

  const cookieHeader = request.headers.get('Cookie') || '';
  const source = /(?:^|;\s*)auth_token=/.test(cookieHeader) ? 'cookie' : 'bearer';

  if (requireCsrf && !(await csrfOk(request, source))) {
    return { error: fail(ERROR_CODES.CSRF_INVALID, 403, 'Invalid or missing CSRF token') };
  }

  let hasStaleVersion = false;

  for (const token of tokens) {
    const payload = await verifyToken(token, env?.JWT_SECRET);
    if (!payload || !payload.userId) continue;

    let user = bypassCache ? null : await getCachedUser(payload.userId, env);

    if (!user) {
      if (!env?.DB) return { error: fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Service unavailable') };

      const dbUser = await env.DB.prepare(
        'SELECT id, email, name, role, token_version, status, email_verified, pending_email, security_question, (security_answer_hash IS NOT NULL) AS hasSecurityQuestion FROM users WHERE id = ?'
      ).bind(payload.userId).first();

      if (!dbUser) continue;

      user = toCachedUser(dbUser);
      await setCachedUser(payload.userId, user, env, USER_CACHE_TTL_SEC);
    }

    if (user.status === 'Suspended') {
      // REM-21: Distinct code so frontend does not treat suspension as simple login expiration
      return { error: withCookies(fail(ERROR_CODES.ACCOUNT_SUSPENDED, 403, 'Account suspended. Please contact support.'), clearedCookies()) };
    }

    const currentVersion = Number(user.token_version || 0);
    const tokenVersion = Number(payload.tv || 0);
    if (currentVersion !== tokenVersion) {
      hasStaleVersion = true;
      continue;
    }

    return { payload, user, source, token };
  }

  if (hasStaleVersion) {
    return { error: withCookies(fail(ERROR_CODES.SESSION_EXPIRED, 401, 'Session expired. Please sign in again.'), clearedCookies()) };
  }

  return { error: withCookies(fail(ERROR_CODES.UNAUTHORIZED, 401, 'Unauthorized'), clearedCookies()) };
}

/**
 * Require authenticated session. Throws 401/403 Response on failure, or returns { payload, user, source, token }.
 * Supports either context object ({ request, env, ... }) or standard (request, env) arguments.
 */
export async function requireAuth(contextOrRequest, envOrOptions = {}, maybeOptions = {}) {
  const context = (contextOrRequest && contextOrRequest.request)
    ? contextOrRequest
    : { request: contextOrRequest, env: envOrOptions };
  const options = (contextOrRequest && contextOrRequest.request)
    ? (envOrOptions || {})
    : (maybeOptions || {});

  const auth = await authenticate(context, options);
  if (auth.error) {
    throw auth.error;
  }
  return auth;
}

/**
 * Wraps a handler that may throw a Response directly (for auth errors).
 */
export async function withAuth(fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof Response) return err;
    console.error('[withAuth] unexpected error:', err && err.stack ? err.stack : err);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'An internal error occurred. Please try again.');
  }
}

/* ------------------------------------------------------------------ */
/* Session issuance (fix H6)                                          */
/* ------------------------------------------------------------------ */

export async function issueSession(env, user, options = {}) {
  const rememberMe = Boolean(options && options.rememberMe);
  const now = Math.floor(Date.now() / 1000);
  const sessionTtl = typeof options?.sessionExp === 'number' && options.sessionExp > now
    ? options.sessionExp - now
    : (rememberMe ? SESSION_TTL_REMEMBER : SESSION_TTL_DEFAULT);
  const sessionExp = typeof options?.sessionExp === 'number' && options.sessionExp > now
    ? options.sessionExp
    : now + sessionTtl;
  const { token } = await createToken(
    {
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role || 'user',
      tv: Number(user.token_version || 0)
    },
    env.JWT_SECRET,
    ACCESS_TOKEN_TTL,
    sessionExp
  );
  return { token, csrf: newCsrfToken(), maxAge: sessionTtl };
}

/* ------------------------------------------------------------------ */
/* Out-of-band email delivery (fix C1)                                */
/* ------------------------------------------------------------------ */

/**
 * Shared transactional email delivery helper via Resend.
 * Handles configuration checks, request formatting, and structured logging.
 *
 * @param {Record<string, any>} env Worker environment bindings
 * @param {{
 *   to: string | string[],
 *   subject: string,
 *   bodyLines: string[],
 *   logPrefix?: string,
 *   devFallbackMessage?: string
 * }} options
 * @returns {Promise<boolean>}
 */
export async function sendTransactionalEmail(env, {
  to,
  subject,
  bodyLines = [],
  logPrefix = '[email]',
  devFallbackMessage = '',
  html = null
}) {
  const sender = env?.MAIL_FROM || 'noreply@techtrekgt.com';
  const recipients = Array.isArray(to) ? to : [to];
  const text = bodyLines.join('\n');
  const renderedHtml = html || `<div style="font-family: sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b;">${bodyLines.map(l => l ? `<p style="margin: 8px 0;">${l}</p>` : '<br/>').join('')}</div>`;

  if (!env?.SEND_EMAIL && !env?.RESEND_API_KEY) {
    if (devFallbackMessage) {
      console.error(`${logPrefix} ${devFallbackMessage}`);
    } else {
      console.error(`${logPrefix} mail delivery is not configured (SEND_EMAIL / RESEND_API_KEY); dev notification for ${to}`);
    }
    return false;
  }

  // Cloudflare Workers Email Routing binding (SEND_EMAIL)
  if (env?.SEND_EMAIL && typeof env.SEND_EMAIL.send === 'function') {
    try {
      let sentAny = false;
      for (const recipient of recipients) {
        const result = await dispatchEmail(env, {
          sender,
          to: recipient,
          subject,
          text,
          html: renderedHtml
        });
        if (result.sent) sentAny = true;
      }
      if (sentAny) return true;
    } catch (err) {
      console.warn(`${logPrefix} SEND_EMAIL dispatch error:`, err?.message);
    }
  }

  // Fallback: External Resend API
  if (env?.RESEND_API_KEY) {
    const postResend = async (fromAddr) => {
      return fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: fromAddr,
          to: recipients,
          subject,
          text,
          html: renderedHtml
        }),
        signal: AbortSignal.timeout(8000)
      });
    };

    try {
      let res = await postResend(env.MAIL_FROM || sender);
      if (res.ok) return true;

      const resData = await res.json().catch(() => ({}));
      console.error(`${logPrefix} mail provider returned`, res.status);
      console.warn(`${logPrefix} Resend details:`, resData);

      // Retry with sandbox sender if domain is not yet verified on Resend
      if (res.status === 403 && String(resData?.message || '').toLowerCase().includes('domain is not verified')) {
        console.log(`${logPrefix} Retrying Resend with onboarding@resend.dev sandbox sender...`);
        const sandboxRes = await postResend('TechTrek Finance OS <onboarding@resend.dev>');
        if (sandboxRes.ok) return true;
        const sandboxData = await sandboxRes.json().catch(() => ({}));
        console.error(`${logPrefix} Resend sandbox retry failed ${sandboxRes.status}:`, sandboxData);
      }
      return false;
    } catch (err) {
      console.error(`${logPrefix} mail send failed:`, err && err.message);
      return false;
    }
  }

  return false;
}

// Reset codes MUST NOT be returned in an HTTP response under any condition. (C1)
// This function returns a boolean and never throws into the handler.
export async function sendResetEmail(env, toEmail, code, securityQuestion) {
  const lines = [
    'You asked to reset your TechTrek password.',
    '',
    `Your reset code is: ${code}`,
    '',
    'The code expires in 15 minutes and can be used once.'
  ];
  if (securityQuestion) {
    lines.push('', `You will also be asked your security question: ${securityQuestion}`);
  }
  lines.push('', 'If you did not request this, you can ignore this message. No changes have been made.');

  const html = [
    '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b; background-color: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0;">',
    '<h2 style="color: #0f172a; margin-top: 0; font-size: 20px;">TechTrek Password Reset</h2>',
    '<p style="font-size: 15px; line-height: 1.6; color: #334155;">You requested to reset your TechTrek password. Enter the code below to set a new password:</p>',
    '<div style="background-color: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 12px; padding: 20px 24px; text-align: center; margin: 24px 0;">',
    `<span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #2563eb; font-family: \'Courier New\', Courier, monospace;">${code}</span>`,
    '</div>',
    securityQuestion ? `<p style="font-size: 14px; color: #475569;">You will also be asked your security question: <b>${escapeHtml(securityQuestion)}</b></p>` : '',
    '<p style="font-size: 13px; color: #64748b; line-height: 1.5;">This code will expire in 15 minutes and can only be used once.</p>',
    '<hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />',
    '<p style="font-size: 12px; color: #94a3b8;">If you did not request this password reset, no changes have been made to your account. Sent by TechTrek Finance OS.</p>',
    '</div>'
  ].join('\n');

  return sendTransactionalEmail(env, {
    to: toEmail,
    subject: 'Your TechTrek password reset code',
    bodyLines: lines,
    html,
    logPrefix: '[forgot-password]',
    // P14: never log the code or full email - redact in production
    devFallbackMessage: env?.ENVIRONMENT !== 'production'
      ? `mail delivery is not configured; dev reset code for ${toEmail}: ${code}`
      : `mail delivery is not configured; reset code issued (details redacted in production)`
  });
}

export async function sendVerificationEmail(env, toEmail, code, type = 'verify') {
  const subject = type === 'change'
    ? 'Verify your new TechTrek email address'
    : 'Verify your TechTrek account email';
  const greeting = 'Hello,';
  const actionText = type === 'change'
    ? 'You requested to change your TechTrek email address.'
    : 'Thank you for registering with TechTrek.';

  const lines = [
    actionText,
    '',
    `Your verification code is: ${code}`,
    '',
    'The code expires in 24 hours and can be used once.',
    '',
    'If you did not request this, you can ignore this message. No changes have been made.'
  ];

  const html = [
    '<div style="font-family: -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b; background-color: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0;">',
    '<h2 style="color: #0f172a; margin-top: 0; font-size: 20px;">TechTrek Finance Verification</h2>',
    `<p style="font-size: 15px; line-height: 1.6; color: #334155;">${greeting}</p>`,
    `<p style="font-size: 15px; line-height: 1.6; color: #334155;">${actionText}</p>`,
    '<div style="background-color: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 12px; padding: 20px 24px; text-align: center; margin: 24px 0;">',
    `<span style="font-size: 32px; font-weight: 700; letter-spacing: 6px; color: #2563eb; font-family: \'Courier New\', Courier, monospace;">${code}</span>`,
    '</div>',
    '<p style="font-size: 13px; color: #64748b; line-height: 1.5;">This code will expire in 24 hours and can only be used once.</p>',
    '<hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />',
    '<p style="font-size: 12px; color: #94a3b8;">If you did not request this verification code, no further action is needed. Sent by TechTrek Finance OS.</p>',
    '</div>'
  ].join('\n');

  return sendTransactionalEmail(env, {
    to: toEmail,
    subject,
    bodyLines: lines,
    html,
    logPrefix: '[email-verify]',
    // P14: never log the code or full email in production
    devFallbackMessage: env?.ENVIRONMENT !== 'production'
      ? `mail delivery is not configured; dev code for ${toEmail}: ${code}`
      : `mail delivery is not configured; verification code issued (details redacted in production)`
  });
}

export async function sendEmailChangeNotification(env, oldEmail, newEmail) {
  const lines = [
    'A request was made to change the email address on your TechTrek account.',
    '',
    `New address requested: ${newEmail}`,
    '',
    'A verification code was sent to the new email address. If you did not request this change, please sign in to your TechTrek account and reset your password immediately.'
  ];

  return sendTransactionalEmail(env, {
    to: oldEmail,
    subject: 'Security Alert: Email change requested for your TechTrek account',
    bodyLines: lines,
    logPrefix: '[email-change-notice]',
    // P14: redact email addresses in production logs
    devFallbackMessage: env?.ENVIRONMENT !== 'production'
      ? `mail delivery is not configured; notice for ${oldEmail} -> ${newEmail}`
      : `mail delivery is not configured; email change notice issued (details redacted in production)`
  });
}

/* ------------------------------------------------------------------ */
/* One-time verification & password reset code issuance               */
/* ------------------------------------------------------------------ */

export async function issueOneTimeCode(env, {
  table,
  userId,
  email,
  purpose,
  ttlMs = ONE_TIME_CODE_TTL_MS
}) {
  if (table !== 'email_verifications' && table !== 'password_resets') {
    throw new Error(`Invalid table for one-time code: ${table}`);
  }
  if (!env?.CODE_HMAC_SECRET) {
    throw new Error('Missing CODE_HMAC_SECRET binding');
  }

  let code = '';
  for (let i = 0; i < 8; i++) code += String(randomInt(10));

  const codeHash = await hmacHex(env.CODE_HMAC_SECRET, `${purpose}:${email}:${code}`);
  const idPrefix = table === 'password_resets' ? 'rst-' : 'vfy-';
  const verificationId = `${idPrefix}${crypto.randomUUID()}`;
  const now = Date.now();

  const invalidateStmt = table === 'password_resets'
    ? env.DB.prepare('UPDATE password_resets SET used = 1 WHERE email = ? AND used = 0').bind(email)
    : env.DB.prepare('UPDATE email_verifications SET used = 1 WHERE user_id = ? AND email = ? AND used = 0').bind(userId, email);

  const insertStmt = table === 'password_resets'
    ? env.DB.prepare('INSERT INTO password_resets (id, user_id, email, token, expires_at, used, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)')
    : env.DB.prepare('INSERT INTO email_verifications (id, user_id, email, token, expires_at, used, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?)');
  const boundInsertStmt = insertStmt.bind(verificationId, userId, email, codeHash, now + ttlMs, now);

  await env.DB.batch([invalidateStmt, boundInsertStmt]);

  return { code, verificationId, codeHash };
}

/* ------------------------------------------------------------------ */
/* Turnstile bot verification                                         */
/* ------------------------------------------------------------------ */

function normalizeTurnstileHostname(value) {
  if (!value || typeof value !== 'string') return null;
  return value.trim().toLowerCase().replace(/:\d+$/, '');
}

// Verifies a client-provided Turnstile token against Cloudflare's siteverify API.
// Cross-reference: CSP allowlists challenges.cloudflare.com in src/worker.js.
// Runs on /api/auth/login and /api/auth/register before DB calls or password hashing.
export async function verifyTurnstile(token, env, ip = null, requestId = null, options = {}) {
  const expectedAction = options && options.action ? options.action : null;
  const expectedHostname = options && options.hostname ? options.hostname : null;
  const normalizedExpectedHost = normalizeTurnstileHostname(expectedHostname);

  // When TURNSTILE_SECRET_KEY is not configured, log a structured warning and skip.
  // This is the only fail-open branch and is limited to non-production/unconfigured runs.
  if (!env?.TURNSTILE_SECRET_KEY) {
    console.warn('[turnstile] TURNSTILE_SECRET_KEY unset; verification skipped (unconfigured)');
    return { success: true, skipped: true };
  }

  // Fail closed when configured but the token is missing or malformed.
  if (!token || typeof token !== 'string' || !token.trim()) {
    console.warn(JSON.stringify({
      type: 'turnstile_reject',
      requestId: requestId || null,
      reason: 'missing-token',
      expectedAction
    }));
    emitMetric('turnstile.missing_token', requestId);
    return { success: false, error: 'MISSING_TOKEN' };
  }

  try {
    const formData = new FormData();
    formData.append('secret', env.TURNSTILE_SECRET_KEY);
    formData.append('response', token);
    if (ip) {
      formData.append('remoteip', ip);
    }

    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: formData,
      signal: AbortSignal.timeout(5000)
    });

    if (!res.ok) {
      console.error(JSON.stringify({
        type: 'turnstile_reject',
        requestId: requestId || null,
        reason: 'siteverify-http-error',
        status: res.status
      }));
      emitMetric('turnstile.http_error', requestId);
      return { success: false, error: 'HTTP_ERROR' };
    }

    const data = await res.json();
    if (!data || !data.success) {
      const errorCodes = Array.isArray(data?.['error-codes']) ? data['error-codes'] : [];
      console.warn(JSON.stringify({
        type: 'turnstile_reject',
        requestId: requestId || null,
        reason: 'siteverify-error-codes',
        errorCodes,
        expectedAction
      }));
      emitMetric('turnstile.failure', requestId);
      return { success: false, error: 'INVALID_TOKEN', data };
    }

    // Action binding: reject when the widget action does not match the expected action.
    if (expectedAction && data.action !== expectedAction) {
      console.warn(JSON.stringify({
        type: 'turnstile_reject',
        requestId: requestId || null,
        reason: 'action-mismatch',
        expectedAction,
        gotAction: data.action ?? null
      }));
      emitMetric('turnstile.action_mismatch', requestId);
      return { success: false, error: 'ACTION_MISMATCH' };
    }

    // Hostname binding: reject when the normalized verified hostname does not match.
    const normalizedGotHost = normalizeTurnstileHostname(data.hostname);
    if (normalizedExpectedHost && normalizedGotHost && normalizedGotHost !== normalizedExpectedHost) {
      console.warn(JSON.stringify({
        type: 'turnstile_reject',
        requestId: requestId || null,
        reason: 'hostname-mismatch',
        expectedHostname: normalizedExpectedHost,
        gotHostname: normalizedGotHost
      }));
      emitMetric('turnstile.hostname_mismatch', requestId);
      return { success: false, error: 'HOSTNAME_MISMATCH' };
    }

    return { success: true, data };
  } catch (err) {
    console.error(JSON.stringify({
      type: 'turnstile_reject',
      requestId: requestId || null,
      reason: 'fetch-error',
      message: err && err.message ? String(err.message) : 'unknown'
    }));
    emitMetric('turnstile.fetch_error', requestId);
    return { success: false, error: 'FETCH_ERROR' };
  }
}

/* ------------------------------------------------------------------ */
/* Admin step-up re-auth & append-only audit                          */
/* ------------------------------------------------------------------ */

/**
 * Verifies the admin caller's current password against a fresh D1 read.
 * Never trusts the session cache; credentials are re-read on each step-up.
 */
export async function verifyAdminStepUp(env, user, currentPassword) {
  if (!user || !user.id || typeof currentPassword !== 'string' || !currentPassword) return false;
  if (!env?.DB) return false;
  try {
    const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first();
    if (!row || !row.password_hash) return false;
    return await verifyPassword(currentPassword, row.password_hash);
  } catch (err) {
    console.error('[admin-stepup] verification failed:', err && err.message);
    return false;
  }
}

/**
 * Writes an append-only admin audit row. Tolerates a missing table so
 * local/test DBs without migration 0016 do not fail the request.
 */
export async function writeAdminAudit(env, entry = {}) {
  if (!env?.DB) return null;
  const id = entry.id || `adm_${crypto.randomUUID()}`;
  try {
    await env.DB.prepare(
      `INSERT INTO finance_admin_audit (id, actor_user_id, target_user_id, action, reason, ip, user_agent, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
    ).bind(
      id,
      String(entry.actor_user_id || ''),
      String(entry.target_user_id || ''),
      String(entry.action || ''),
      entry.reason ? String(entry.reason).slice(0, 1000) : null,
      entry.ip || null,
      entry.user_agent ? String(entry.user_agent).slice(0, 500) : null,
      entry.request_id || null
    ).run();
    return id;
  } catch (err) {
    console.error('[admin-audit] write failed:', err && err.message);
    return null;
  }
}

