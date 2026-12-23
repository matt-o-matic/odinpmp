import { Router } from 'express';
import { z } from 'zod';

import { HttpError } from '../../lib/errors/http-error.js';
import { createAuthMiddleware } from '../../lib/http/auth-middleware.js';
import { getRequestIp } from '../../lib/http/request-meta.js';
import { createTokenBucket } from '../../lib/http/token-bucket.js';
import {
  checkPasswordReset,
  completePasswordReset,
  requestPasswordReset,
  sendPasswordResetAsAdmin,
} from './password-reset.js';

const HOUR_SECONDS = 60 * 60;

// Requests per email and per IP address. Keys are the normalized email or the address, so an
// unknown email is limited exactly as a real one is. In this process only, as the other public
// limits are (lib/http/token-bucket.js).
export const DEFAULT_PASSWORD_RESET_LIMITS = Object.freeze({
  checksPerIp: { capacity: 60, refillPerSecond: 60 / HOUR_SECONDS },
  requestsPerEmail: { capacity: 5, refillPerSecond: 5 / HOUR_SECONDS },
  requestsPerIp: { capacity: 20, refillPerSecond: 20 / HOUR_SECONDS },
});

export function createPasswordResetRateLimiter({ limits = DEFAULT_PASSWORD_RESET_LIMITS, now = () => Date.now() } = {}) {
  const checksPerIp = createTokenBucket({ ...limits.checksPerIp, now });
  const requestsPerEmail = createTokenBucket({ ...limits.requestsPerEmail, now });
  const requestsPerIp = createTokenBucket({ ...limits.requestsPerIp, now });
  const verdict = (result) => (result.allowed ? null : { retryAfterSeconds: result.retryAfterSeconds });
  return {
    checkLink({ ipAddress }) {
      return verdict(checksPerIp.take(`ip:${ipAddress || 'unknown'}`));
    },
    checkRequest({ email, ipAddress }) {
      return verdict(requestsPerIp.take(`ip:${ipAddress || 'unknown'}`)) ?? verdict(requestsPerEmail.take(`email:${email}`));
    },
  };
}

const requestSchema = z.object({ email: z.string().trim().toLowerCase().email().max(320) }).strict();
const tokenSchema = z.string().trim().min(16).max(200);
const checkSchema = z.object({ token: tokenSchema }).strict();
const completeSchema = z.object({ password: z.string().max(200), token: tokenSchema }).strict();
const adminSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320).optional(),
  userId: z.string().trim().min(1).max(64).optional(),
}).strict().refine((body) => Boolean(body.email) !== Boolean(body.userId), { message: 'Send either userId or email.' });

function rateLimited(response, verdict) {
  response.setHeader('Retry-After', String(verdict.retryAfterSeconds));
  response.status(429).json({ details: { code: 'rate_limited', retryAfterSeconds: verdict.retryAfterSeconds }, error: 'Too many tries. Wait a little, then try again.', ok: false });
}

function serviceDeps(deps) {
  return {
    authRepository: deps.authRepository,
    clock: deps.passwordResetClock,
    enterpriseOidcService: deps.enterpriseOidcService,
    frontendAppUrl: deps.frontendAppUrl,
    mailRepository: deps.mailRepository,
    passwordResetRepository: deps.passwordResetRepository,
    sessionsRepository: deps.sessionsRepository,
  };
}

/** Mounted at /api/auth/password-reset: the forgot-password steps, used without a session. */
export function createPasswordResetRouter(deps) {
  const router = Router();
  const svc = serviceDeps(deps);
  const limiter = deps.passwordResetRateLimiter ?? createPasswordResetRateLimiter();

  router.post('/request', async (request, response, next) => {
    try {
      const { email } = requestSchema.parse(request.body ?? {});
      const verdict = limiter.checkRequest({ email, ipAddress: getRequestIp(request) });
      if (verdict) return rateLimited(response, verdict);
      if (!svc.passwordResetRepository) throw new HttpError(503, 'Password resets are not available right now.');
      return response.status(202).json(await requestPasswordReset(svc, { email }));
    } catch (error) {
      return next(error);
    }
  });

  router.post('/check', async (request, response, next) => {
    try {
      const { token } = checkSchema.parse(request.body ?? {});
      const verdict = limiter.checkLink({ ipAddress: getRequestIp(request) });
      if (verdict) return rateLimited(response, verdict);
      return response.set('Cache-Control', 'no-store').status(200).json(await checkPasswordReset(svc, { token }));
    } catch (error) {
      return next(error);
    }
  });

  router.post('/complete', async (request, response, next) => {
    try {
      const input = completeSchema.parse(request.body ?? {});
      const verdict = limiter.checkLink({ ipAddress: getRequestIp(request) });
      if (verdict) return rateLimited(response, verdict);
      return response.set('Cache-Control', 'no-store').status(200).json(await completePasswordReset(svc, input));
    } catch (error) {
      return next(error);
    }
  });

  return router;
}

/**
 * Mounted at /api/tenants/password-resets: a workspace admin emails a member a reset link.
 * MCP credentials work here too (mcp/access/accounts.js), so an agent can send one for the admin.
 */
export function createPasswordResetAdminRouter(deps) {
  const router = Router();
  const svc = serviceDeps(deps);
  router.use(createAuthMiddleware({ allowMcp: true, authRepository: deps.authRepository, tokenService: deps.tokenService }));

  router.post('/', async (request, response, next) => {
    try {
      const input = adminSchema.parse(request.body ?? {});
      const admin = request.auth.user;
      const membership = admin?.memberships?.[0];
      if (!membership?.tenantId) throw new HttpError(403, 'This account is not assigned to a workspace.');
      if (membership.role !== 'admin') throw new HttpError(403, 'Only a workspace admin can send a password reset.');
      if (!svc.passwordResetRepository) throw new HttpError(503, 'Password resets are not available right now.');
      const result = await sendPasswordResetAsAdmin(svc, { admin, email: input.email, tenantId: membership.tenantId, userId: input.userId });
      response.status(202).json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
