import { authenticate, readJson, json, fail, MAX_BODY_AUTH, ERROR_CODES, invalidateCachedUser, verifyAdminStepUp, writeAdminAudit, emitMetric } from '../../utils/auth.js';
import { enforceRateLimit, getClientIp } from '../../utils/rateLimit.js';

export async function onRequestPost(context) {
  const { request, env, requestId } = context;

  const limited = await enforceRateLimit(context, 'admin-status', 30, 60);
  if (limited) return limited;

  try {
    const auth = await authenticate(context, { requireCsrf: true });
    if (auth.error) return auth.error;
    const { user: caller } = auth;

    if (String(caller.role || 'user') !== 'admin') {
      return fail(ERROR_CODES.FORBIDDEN, 403, 'Forbidden');
    }

    if (!env?.DB) {
      return fail(ERROR_CODES.SERVICE_UNAVAILABLE, 503, 'Database binding not available');
    }

    const body = await readJson(request, MAX_BODY_AUTH);
    if (!body || typeof body !== 'object') {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request body');
    }

    const targetUserId = context.params?.id || body.userId;
    if (!targetUserId || typeof targetUserId !== 'string') {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'User ID is required');
    }

    const { status } = body;
    if (status !== 'Active' && status !== 'Suspended') {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid status value. Allowed values: Active, Suspended');
    }

    if (targetUserId === caller.id && status === 'Suspended') {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Cannot suspend your own account');
    }

    // FIN-SEC-05: require fresh step-up re-auth + explicit confirmation before mutation.
    if (body.confirmation !== true) {
      return fail(ERROR_CODES.VALIDATION_ERROR, 400, 'Confirmation is required for this action.', requestId);
    }
    const stepUpOk = await verifyAdminStepUp(env, caller, typeof body.stepUpPassword === 'string' ? body.stepUpPassword : '');
    if (!stepUpOk) {
      emitMetric('admin.stepup_failed', requestId);
      return fail(ERROR_CODES.INVALID_CREDENTIALS, 401, 'Current password verification failed. Please re-authenticate.', requestId);
    }

    const targetUser = await env.DB.prepare(
      'SELECT id, email, status, token_version FROM users WHERE id = ?'
    ).bind(targetUserId).first();

    if (!targetUser) {
      return fail(ERROR_CODES.NOT_FOUND, 404, 'User not found');
    }

    // When suspending a user, bump token_version to immediately revoke all active sessions.
    const currentTv = Number(targetUser.token_version || 0);
    const newTv = status === 'Suspended' ? currentTv + 1 : currentTv;

    await env.DB.prepare(
      'UPDATE users SET status = ?, token_version = ? WHERE id = ?'
    ).bind(status, newTv, targetUserId).run();

    await invalidateCachedUser(targetUserId, env);

    await writeAdminAudit(env, {
      actor_user_id: caller.id,
      target_user_id: targetUserId,
      action: status === 'Suspended' ? 'suspend' : 'activate',
      reason: `Status set to ${status}`,
      ip: getClientIp(request, env),
      user_agent: request.headers.get('user-agent') || null,
      request_id: requestId || null
    });

    return json({
      success: true,
      message: `User status updated to ${status}.`,
      userId: targetUserId,
      status
    });

  } catch (err) {
    console.error('[admin/user-status] error:', err && err.message);
    return fail(ERROR_CODES.INTERNAL_ERROR, 500, 'Failed to update user status');
  }
}
