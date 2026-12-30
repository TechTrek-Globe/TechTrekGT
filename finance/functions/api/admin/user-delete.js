import { authenticate, readJson, json, fail, MAX_BODY_AUTH, ERROR_CODES, invalidateCachedUser, verifyAdminStepUp, writeAdminAudit, emitMetric } from '../../utils/auth.js';
import { enforceRateLimit, getClientIp } from '../../utils/rateLimit.js';
import { deleteUserAccount } from '../../utils/deleteAccount.js';

export async function handleUserDelete(context) {
  const { request, env, requestId } = context;

  const limited = await enforceRateLimit(context, 'admin-delete', 20, 60);
  if (limited) return limited;

  try {
    const auth = await authenticate(context, { requireCsrf: request.method !== 'GET' });
    if (auth.error) return auth.error;
    const { user: caller } = auth;

    if (String(caller.role || 'user') !== 'admin') {
      return fail(ERROR_CODES.FORBIDDEN, 403, 'Forbidden: Administrator privileges required', requestId);
    }

    if (!env?.DB) {
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Database binding not available', requestId);
    }

    let targetUserId;
    let body = {};
    if (request.method === 'POST') {
      body = await readJson(request, MAX_BODY_AUTH) || {};
      targetUserId = body.userId;
    } else {
      const url = new URL(request.url);
      targetUserId = url.searchParams.get('userId') || url.searchParams.get('user_id');
      body = await readJson(request, MAX_BODY_AUTH) || {};
    }

    if (!targetUserId || typeof targetUserId !== 'string') {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'User ID is required', requestId);
    }

    // FIN-SEC-05: require fresh step-up re-auth + explicit confirmation before deletion.
    if (body.confirmation !== true) {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Confirmation is required for this action.', requestId);
    }
    const stepUpOk = await verifyAdminStepUp(env, caller, typeof body.stepUpPassword === 'string' ? body.stepUpPassword : '');
    if (!stepUpOk) {
      emitMetric('admin.stepup_failed', requestId);
      return fail(ERROR_CODES.INVALID_CREDENTIALS, 401, 'Current password verification failed. Please re-authenticate.', requestId);
    }

    const result = await deleteUserAccount(env.DB, targetUserId, caller.id);
    if (!result.ok) {
      return fail(ERROR_CODES.INTERNAL_ERROR, result.status || 500, result.error || 'Failed to delete user account', requestId);
    }

    if (invalidateCachedUser) {
      invalidateCachedUser(targetUserId);
    }

    const isSelf = result.isSelf;
    await writeAdminAudit(env, {
      actor_user_id: caller.id,
      target_user_id: targetUserId,
      action: isSelf ? 'self_delete' : 'delete',
      reason: isSelf ? 'Administrator deleted own account' : 'Administrator deleted user account',
      ip: getClientIp(request, env),
      user_agent: request.headers.get('user-agent') || null,
      request_id: requestId || null
    });
    const extraHeaders = isSelf ? {
      'Set-Cookie': 'auth_token=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'
    } : {};

    return new Response(JSON.stringify({
      success: true,
      userId: targetUserId,
      isSelf,
      message: isSelf
        ? 'Your administrator account has been permanently deleted.'
        : `Account for ${result.email} has been permanently deleted.`
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...extraHeaders }
    });
  } catch (err) {
    console.error('[admin/user-delete] error:', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'Failed to delete user account', requestId);
  }
}

