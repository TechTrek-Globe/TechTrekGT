import {
  verifyPassword, hashPassword, needsRehash, readJson, asTrimmedString,
  json, fail, issueSession, sessionCookies, withCookies, clearedCookies, newCsrfToken,
  verifyTurnstile, ERROR_CODES, emitMetric, toPublicUser, isThreePartHash,
  isTrustedDeviceEnabled, readTrustedDeviceToken, verifyTrustedDeviceToken,
  createTrustedDeviceToken, trustedDeviceCookies, clearTrustedDeviceCookies,
  MAX_BODY_AUTH, MAX_EMAIL_LEN, MAX_PASS_LEN
} from '../../utils/auth.js';
import { enforceRateLimit, getClientIp } from '../../utils/rateLimit.js';

export async function onRequestPost(context) {
  const { request, env, requestId } = context;

  const limited = await enforceRateLimit(context, 'login', 10, 60);
  if (limited) return limited;

  try {
    const body = await readJson(request, MAX_BODY_AUTH);
    if (!body) return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request body.', requestId);

    const rawEmail = asTrimmedString(body.email, MAX_EMAIL_LEN);
    const { password } = body;

    // Trusted-device check: valid tt_trusted_device cookie can skip in-app Turnstile only.
    let tdPayload = null;
    let shouldClearTrustedCookie = false;
    let usingTrustedDevice = false;
    if (isTrustedDeviceEnabled(env) && env.JWT_SECRET) {
      const rawTdToken = readTrustedDeviceToken(request);
      if (rawTdToken) {
        tdPayload = await verifyTrustedDeviceToken(rawTdToken, env.JWT_SECRET);
        if (!tdPayload) {
          shouldClearTrustedCookie = true;
        } else if (
          (!rawEmail && body.useTrustedDevice !== false) ||
          (rawEmail && rawEmail.toLowerCase() === tdPayload.email)
        ) {
          usingTrustedDevice = true;
        }
      }
    }

    let cleanEmail;
    if (usingTrustedDevice) {
      emitMetric('auth.login.turnstile_skipped_trusted_device', requestId);
      cleanEmail = tdPayload.email;
    } else {
      // Turnstile bot verification (cross-reference: CSP challenges.cloudflare.com)
      // Runs before account rate limiting, DB lookups, or password hashing.
      const turnstileToken = body.turnstileToken || body['cf-turnstile-response'];
      const ip = getClientIp(request, env);
      const turnstileCheck = await verifyTurnstile(turnstileToken, env, ip, requestId, {
        action: 'login',
        hostname: new URL(request.url).hostname
      });
      if (!turnstileCheck.success) {
        const res = fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Security verification failed. Please try again.', requestId);
        return shouldClearTrustedCookie ? withCookies(res, clearTrustedDeviceCookies()) : res;
      }

      if (!rawEmail) {
        const res = fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Email and password are required.', requestId);
        return shouldClearTrustedCookie ? withCookies(res, clearTrustedDeviceCookies()) : res;
      }
      cleanEmail = rawEmail.toLowerCase();
    }

    if (typeof password !== 'string') {
      const res = fail(ERROR_CODES.VALIDATION_ERROR, 400, usingTrustedDevice ? 'Password is required.' : 'Email and password are required.', requestId);
      return shouldClearTrustedCookie ? withCookies(res, clearTrustedDeviceCookies()) : res;
    }

    if (!env.DB || !env.JWT_SECRET) {
      console.error('[login] missing DB or JWT_SECRET binding', requestId ? { requestId } : '');
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Service unavailable. Please try again later.', requestId);
    }

    const accountLimited = await enforceRateLimit(context, 'login-account', 10, 300, cleanEmail);
    if (accountLimited) return accountLimited;

    let user;
    try {
      user = await env.DB.prepare(
        'SELECT id, email, name, password_hash, role, token_version, security_question, security_answer_hash, status, email_verified, email_verified_at, sign_in_count, pending_email, force_password_reset FROM users WHERE email = ?'
      ).bind(cleanEmail).first();
    } catch {
      user = await env.DB.prepare(
        'SELECT id, email, name, password_hash, role, token_version, security_question, security_answer_hash, status, email_verified, pending_email, force_password_reset FROM users WHERE email = ?'
      ).bind(cleanEmail).first();
    }

    // Timing equalization: perform a hash even when the account does not exist
    // so the response time does not reveal whether the address is registered. (H7)
    if (!user) {
      await hashPassword(password).catch(() => {});
      emitMetric('auth.login.invalid_credentials', requestId);
      if (usingTrustedDevice || shouldClearTrustedCookie) {
        emitMetric('auth.login.trusted_device_cleared', requestId);
        return withCookies(json({
          error: 'Invalid password. Please sign in with your email and password.',
          code: ERROR_CODES.INVALID_CREDENTIALS,
          trustedDeviceCleared: true,
          requireTurnstile: true,
          ...(requestId ? { requestId } : {})
        }, 401), [...clearedCookies(), ...clearTrustedDeviceCookies()]);
      }
      return fail(ERROR_CODES.INVALID_CREDENTIALS, 401, 'Invalid email or password.', requestId);
    }

    // Forced password reset check (HIGH-6):
    // Accounts marked with force_password_reset or legacy non-3-part hashes must reset password.
    if (user.force_password_reset === 1 || !isThreePartHash(user.password_hash)) {
      emitMetric('auth.login.force_password_reset', requestId);
      emitMetric('auth.login.trusted_device_cleared', requestId);
      return withCookies(json({
        error: 'Password reset required. Your account security credentials must be updated before logging in.',
        code: 'PASSWORD_RESET_REQUIRED',
        forcePasswordReset: true,
        requiresReset: true,
        redirectTo: '/reset-password',
        email: user.email,
        ...(requestId ? { requestId } : {})
      }, 403), [...clearedCookies(), ...clearTrustedDeviceCookies()]);
    }

    const isValid = await verifyPassword(password, user.password_hash);
    if (!isValid) {
      emitMetric('auth.login.invalid_credentials', requestId);
      if (usingTrustedDevice || shouldClearTrustedCookie) {
        emitMetric('auth.login.trusted_device_cleared', requestId);
        return withCookies(json({
          error: 'Invalid password. Please sign in with your email and password.',
          code: ERROR_CODES.INVALID_CREDENTIALS,
          trustedDeviceCleared: true,
          requireTurnstile: true,
          ...(requestId ? { requestId } : {})
        }, 401), [...clearedCookies(), ...clearTrustedDeviceCookies()]);
      }
      return withCookies(fail(ERROR_CODES.INVALID_CREDENTIALS, 401, 'Invalid email or password.', requestId), clearedCookies());
    }

    if (user.status === 'Suspended') {
      emitMetric('auth.login.trusted_device_cleared', requestId);
      // REM-21: Distinct code so frontend distinguishes suspended accounts from unauthenticated sessions
      return withCookies(fail(ERROR_CODES.ACCOUNT_SUSPENDED, 403, 'Account suspended. Please contact support.', requestId), [...clearedCookies(), ...clearTrustedDeviceCookies()]);
    }

    const signInCount = Number(user.sign_in_count || 0);
    const isEmailVerified = Number(user.email_verified) === 1 || Boolean(user.email_verified_at);

    if (!isEmailVerified && signInCount >= 1) {
      emitMetric('auth.login.verification_required', requestId);
      emitMetric('auth.login.trusted_device_cleared', requestId);
      return withCookies(json({
        error: 'Email verification required. Please enter the 8-digit verification code sent to your email or request a new one.',
        code: ERROR_CODES.EMAIL_VERIFICATION_REQUIRED,
        requiresVerification: true,
        email: user.email,
        ...(requestId ? { requestId } : {})
      }, 403), [...clearedCookies(), ...clearTrustedDeviceCookies()]);
    }

    try {
      await env.DB.prepare('UPDATE users SET sign_in_count = COALESCE(sign_in_count, 0) + 1 WHERE id = ?').bind(user.id).run();
    } catch (countErr) {
      console.warn('[login] update sign_in_count warning:', countErr && countErr.message);
    }

    // Transparent rehash on login: upgrades 310k-era or legacy two-part hashes
    // without requiring the user to reset their password. (C2)
    if (needsRehash(user.password_hash)) {
      try {
        const fresh = await hashPassword(password);
        await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(fresh, user.id).run();
        emitMetric('auth.login.rehash', requestId);
      } catch (rehashErr) {
        console.error('[login] rehash failed (non-fatal):', requestId ? { requestId } : '', rehashErr && rehashErr.message);
      }
    }

    const shouldRemember = Boolean(body.rememberMe || usingTrustedDevice);
    const { token, csrf, maxAge } = await issueSession(env, user, { rememberMe: shouldRemember });
    const cookies = [...sessionCookies(token, csrf, maxAge)];

    if (isTrustedDeviceEnabled(env) && (Boolean(body.rememberMe) || Boolean(body.trustDevice) || usingTrustedDevice)) {
      const { token: tdToken } = await createTrustedDeviceToken(user, env.JWT_SECRET);
      cookies.push(...trustedDeviceCookies(tdToken));
      if (usingTrustedDevice) {
        emitMetric('auth.login.trusted_device_used', requestId);
      }
    } else if (shouldClearTrustedCookie) {
      cookies.push(...clearTrustedDeviceCookies());
    }

    emitMetric('auth.login.success', requestId);

    return withCookies(
      json({
        success: true,
        user: toPublicUser(user),
        householdId: null,
        csrfToken: csrf
      }),
      cookies
    );

  } catch (err) {
    console.error('[login] handler error:', requestId ? { requestId } : '', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'An internal error occurred. Please try again.', requestId);
  }
}
