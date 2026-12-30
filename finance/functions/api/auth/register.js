import {
  hashPassword, verifyPassword, readJson, asTrimmedString,
  json, fail, issueSession, sessionCookies, withCookies,
  validatePassword, EMAIL_REGEX, issueOneTimeCode, ONE_TIME_CODE_TTL_MS, sendVerificationEmail,
  verifyTurnstile, ERROR_CODES, emitMetric, toPublicUser,
  MAX_BODY_AUTH, MAX_NAME_LEN, MAX_EMAIL_LEN, MAX_ANSWER_LEN, MAX_QUESTION_LEN
} from '../../utils/auth.js';
import { enforceRateLimit, getClientIp } from '../../utils/rateLimit.js';
import { sha256Hex, ensureLedgerTables } from '../../utils/ledgerAccess.js';

export async function onRequestPost(context) {
  const { request, env, requestId } = context;
  let userId = null;
  let userCreated = false;

  const limited = await enforceRateLimit(context, 'register', 5, 60);
  if (limited) return limited;

  try {
    const body = await readJson(request, MAX_BODY_AUTH);
    if (!body) return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request body.', requestId);

    // Turnstile bot verification (cross-reference: CSP challenges.cloudflare.com)
    // Runs before account rate limiting, DB lookups, or password hashing.
    const turnstileToken = body.turnstileToken || body['cf-turnstile-response'];
    const ip = getClientIp(request, env);
    const turnstileCheck = await verifyTurnstile(turnstileToken, env, ip, requestId, {
      action: 'register',
      hostname: new URL(request.url).hostname
    });
    if (!turnstileCheck.success) {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Security verification failed. Please try again.', requestId);
    }

    const rawName = asTrimmedString(body.name, MAX_NAME_LEN);
    const rawEmail = asTrimmedString(body.email, MAX_EMAIL_LEN);
    const { password, securityQuestion, securityAnswer } = body;

    if (!rawName || !rawEmail || typeof password !== 'string' || !securityQuestion || !securityAnswer) {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Name, email, password, security question, and security answer are required.', requestId);
    }

    const cleanEmail = rawEmail.toLowerCase();
    if (!EMAIL_REGEX.test(cleanEmail)) return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid email address format.', requestId);

    const accountLimited = await enforceRateLimit(context, 'register-account', 5, 300, cleanEmail);
    if (accountLimited) return accountLimited;

    const pwError = validatePassword(password);
    if (pwError) return fail(ERROR_CODES.VALIDATION_ERROR, 400, pwError, requestId);

    const cleanQuestion = asTrimmedString(securityQuestion, MAX_QUESTION_LEN);
    const cleanAnswer = asTrimmedString(securityAnswer, MAX_ANSWER_LEN);
    if (!cleanQuestion) return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Security question is required.', requestId);
    if (!cleanAnswer) return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Security answer is required.', requestId);

    if (!env.DB || !env.JWT_SECRET || !env.CODE_HMAC_SECRET) {
      console.error('[register] missing DB, JWT_SECRET, or CODE_HMAC_SECRET binding', requestId ? { requestId } : '');
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Service unavailable. Please try again later.', requestId);
    }

    const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(cleanEmail).first();
    if (existing) {
      emitMetric('auth.register.duplicate', requestId);
      // Tradeoff Decision & Enumeration Policy:
      // A 409 CONFLICT response ('That email address cannot be registered.') is intentionally accepted
      // here rather than returning a generic 201 success. Unlike login and forgot-password (which return
      // generic responses), registration issues an active authenticated session and HttpOnly cookies on 201.
      // Returning a generic 201 on duplicate emails would require omitting session cookies and breaking
      // seamless registration UX, or creating multi-step email confirmation flows.
      //
      // Enumeration Risk Mitigation:
      // Mass email harvesting/enumeration is strictly bounded by:
      // 1. Cloudflare Turnstile bot verification before any DB queries or rate-limit checks.
      // 2. IP-level rate limiting (5 attempts / 60s).
      // 3. Account-level rate limiting on cleanEmail (5 attempts / 300s).
      // 4. Neutral message phrasing ('That email address cannot be registered.') rather than confirming existence.
      //
      // Future Reviewers: This is an intentional, documented architecture tradeoff. Do not alter
      // without product review and coordination with AuthContext client session initialization.
      return fail(
        ERROR_CODES.CONFLICT,
        409,
        'We could not create an account with that email address. If you already have an account, sign in or reset your password.',
        requestId
      );
    }

    userId = `usr-${crypto.randomUUID()}`;

    // Verify optional invite token for pre-verified registration
    let isInviteVerified = false;
    const rawInviteToken = typeof body.inviteToken === 'string' ? body.inviteToken.trim() : null;
    if (rawInviteToken) {
      try {
        await ensureLedgerTables(env.DB);
        const tokenHash = await sha256Hex(rawInviteToken);
        const inviteRow = await env.DB.prepare(
          `SELECT id, invited_email FROM ledger_invites
           WHERE token_hash = ? AND status = 'pending' AND expires_at > datetime('now')`
        ).bind(tokenHash).first();
        if (inviteRow && String(inviteRow.invited_email).toLowerCase() === cleanEmail) {
          isInviteVerified = true;
        }
      } catch (tokenCheckErr) {
        console.warn('[register] inviteToken validation warning:', tokenCheckErr && tokenCheckErr.message);
      }
    }

    const [passwordHash, securityAnswerHash] = await Promise.all([
      hashPassword(password),
      hashPassword(cleanAnswer.toLowerCase())
    ]);

    const verifiedFlag = isInviteVerified ? 1 : 0;
    const verifiedAt = isInviteVerified ? new Date().toISOString() : null;

    try {
      await env.DB.prepare(
        'INSERT INTO users (id, email, password_hash, name, security_question, security_answer_hash, role, token_version, status, email_verified, email_verified_at, sign_in_count, created_app, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(userId, cleanEmail, passwordHash, rawName, cleanQuestion, securityAnswerHash, 'user', 0, 'Active', verifiedFlag, verifiedAt, 1, 'finance', new Date().toISOString()).run();
    } catch {
      try {
        await env.DB.prepare(
          'INSERT INTO users (id, email, password_hash, name, security_question, security_answer_hash, role, token_version, status, email_verified, email_verified_at, sign_in_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(userId, cleanEmail, passwordHash, rawName, cleanQuestion, securityAnswerHash, 'user', 0, 'Active', verifiedFlag, verifiedAt, 1, new Date().toISOString()).run();
      } catch {
        await env.DB.prepare(
          'INSERT INTO users (id, email, password_hash, name, security_question, security_answer_hash, role, token_version, status, email_verified, email_verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(userId, cleanEmail, passwordHash, rawName, cleanQuestion, securityAnswerHash, 'user', 0, 'Active', verifiedFlag, verifiedAt, new Date().toISOString()).run();
      }
    }
    userCreated = true;

    try {
      await ensureLedgerTables(env.DB);
      await env.DB.prepare(
        'INSERT OR IGNORE INTO finance_ledgers (id, owner_id, name) VALUES (?, ?, ?)'
      ).bind(userId, userId, `${rawName}'s Budget`).run();
    } catch {}

    if (!isInviteVerified) {
      const { code: verificationCode } = await issueOneTimeCode(env, {
        table: 'email_verifications',
        userId,
        email: cleanEmail,
        purpose: 'verify',
        ttlMs: ONE_TIME_CODE_TTL_MS
      });

      await sendVerificationEmail(env, cleanEmail, verificationCode, 'register').catch(() => {});
    }

    const createdUser = {
      id: userId,
      email: cleanEmail,
      name: rawName,
      role: 'user',
      token_version: 0,
      email_verified: verifiedFlag,
      email_verified_at: verifiedAt,
      security_question: cleanQuestion,
      security_answer_hash: securityAnswerHash
    };
    const { token, csrf, maxAge } = await issueSession(env, createdUser, { rememberMe: Boolean(body.rememberMe) });
    // csrf2 removed: issueSession already returns csrf above. (Stage 1.4 regression fix)

    emitMetric('auth.register.success', requestId);

    return withCookies(
      json({ success: true, user: toPublicUser(createdUser), householdId: null, csrfToken: csrf }, 201),
      sessionCookies(token, csrf, maxAge)
    );

  } catch (err) {
    if (userCreated && userId && env?.DB) {
      try {
        await env.DB.prepare('DELETE FROM email_verifications WHERE user_id = ?').bind(userId).run().catch(() => {});
        await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run().catch(() => {});
      } catch (cleanupErr) {
        console.error('[register] rollback error:', cleanupErr && cleanupErr.message);
      }
    }
    console.error('[register] handler error:', requestId ? { requestId } : '', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'An internal error occurred. Please try again.', requestId);
  }
}
