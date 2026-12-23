import bcrypt from 'bcryptjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { HttpError } from '../../lib/errors/http-error.js';
import { buildOperationLogContext, logBackendError } from '../../lib/logging/backend-logger.js';
import { renderEmailFromTemplate } from '../mail/mail.service.js';
import {
  PASSWORD_CHANGED_TEMPLATE_ID,
  PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID,
  PASSWORD_RESET_TEMPLATE_ID,
} from '../mail/password-reset.templates.js';

// Password resets. A person who forgot their password asks for a link from the sign-in page,
// or a workspace admin sends them one. Either way the link goes only to the account's own email
// address, so nobody else learns or sets the password. Setting a new password from the link
// signs the account out of every session.

export const SELF_RESET_LIFETIME_MS = 60 * 60 * 1000;
export const ADMIN_RESET_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 8;
const LINK_UNUSABLE = 'This link has expired or was already used. Ask for a new one from the sign-in page.';

const normalizeEmail = (value) => String(value ?? '').trim().toLowerCase();
const hashToken = (token) => createHash('sha256').update(String(token)).digest('hex');
const iso = (value) => (value ? new Date(value).toISOString() : null);

// 0111_password_reset_requests
export async function ensureMysqlPasswordResetSchema(executor) {
  await executor.execute(`
    CREATE TABLE IF NOT EXISTS password_reset_requests (
      id CHAR(36) NOT NULL PRIMARY KEY,
      user_id CHAR(36) NOT NULL,
      requested_by CHAR(36) NULL,
      token_hash CHAR(64) NOT NULL,
      created_at DATETIME(3) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      used_at DATETIME(3) NULL,
      superseded_at DATETIME(3) NULL,
      UNIQUE KEY uq_password_reset_token (token_hash),
      KEY idx_password_reset_user (user_id)
    )
  `);
}

const fromRow = (row) => (row ? {
  expiresAt: iso(row.expires_at ?? row.expiresAt),
  id: row.id,
  requestedBy: row.requested_by ?? row.requestedBy ?? null,
  userId: row.user_id ?? row.userId,
} : null);

export function createInMemoryPasswordResetRepository() {
  const rows = [];
  const open = (row, now) => !row.usedAt && !row.supersededAt && Date.parse(row.expiresAt) > now.valueOf();
  return {
    rows,
    async create({ expiresAt, now, requestedBy, tokenHash, userId }) {
      const row = { createdAt: now.toISOString(), expiresAt: expiresAt.toISOString(), id: randomUUID(), requestedBy, supersededAt: null, tokenHash, usedAt: null, userId };
      rows.push(row);
      return fromRow(row);
    },
    async findOpenByTokenHash({ now, tokenHash }) {
      return fromRow(rows.find((row) => row.tokenHash === tokenHash && open(row, now)) ?? null);
    },
    async markUsed({ id, now }) {
      const row = rows.find((entry) => entry.id === id && open(entry, now));
      if (!row) return false;
      row.usedAt = now.toISOString();
      for (const other of rows) if (other.userId === row.userId && other !== row && !other.usedAt && !other.supersededAt) other.supersededAt = now.toISOString();
      return true;
    },
  };
}

export function createMysqlPasswordResetRepository({ pool }) {
  return {
    async create({ expiresAt, now, requestedBy, tokenHash, userId }) {
      const id = randomUUID();
      await pool.execute('DELETE FROM password_reset_requests WHERE expires_at <= ?', [new Date(now.valueOf() - ADMIN_RESET_LIFETIME_MS)]);
      await pool.execute(
        'INSERT INTO password_reset_requests (id, user_id, requested_by, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, userId, requestedBy ?? null, tokenHash, now, expiresAt],
      );
      return fromRow({ expires_at: expiresAt, id, requested_by: requestedBy, user_id: userId });
    },
    async findOpenByTokenHash({ now, tokenHash }) {
      const [rows] = await pool.execute(
        'SELECT * FROM password_reset_requests WHERE token_hash = ? AND used_at IS NULL AND superseded_at IS NULL AND expires_at > ? LIMIT 1',
        [tokenHash, now],
      );
      return fromRow(rows[0]);
    },
    // Uses the link once, and voids every other open link for the same account.
    async markUsed({ id, now }) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const [result] = await connection.execute(
          'UPDATE password_reset_requests SET used_at = ? WHERE id = ? AND used_at IS NULL AND superseded_at IS NULL AND expires_at > ?',
          [now, id, now],
        );
        if (result.affectedRows !== 1) {
          await connection.rollback();
          return false;
        }
        const [[used]] = await connection.execute('SELECT user_id FROM password_reset_requests WHERE id = ?', [id]);
        await connection.execute(
          'UPDATE password_reset_requests SET superseded_at = ? WHERE user_id = ? AND id <> ? AND used_at IS NULL AND superseded_at IS NULL',
          [now, used.user_id, id],
        );
        await connection.commit();
        return true;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

const nowOf = (deps) => (deps.clock ? deps.clock() : new Date());

function appBase(deps) {
  return String(deps.frontendAppUrl || 'http://localhost:5173/app').replace(/\/$/, '');
}

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

async function queueTemplate(deps, { recipientEmail, templateId, vars }) {
  if (!deps.mailRepository?.queueMail) return false;
  try {
    const escaped = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, escapeText(value)]));
    const rendered = await renderEmailFromTemplate({ mailRepository: deps.mailRepository, templateId, vars: escaped });
    // A fresh target per email: the queue skips a second email with the same target.
    return Boolean(await deps.mailRepository.queueMail({ body: rendered.body, recipientEmail, subject: rendered.subject, targetId: randomUUID(), templateId }));
  } catch (error) {
    logBackendError({ context: buildOperationLogContext('auth.passwordReset.mail', { templateId }), error, level: 'warn', message: 'A password reset email could not be queued.' });
    return false;
  }
}

// How an account signs in when it has no Odin password, or null when it uses a password.
async function otherSignInMethod(deps, account) {
  if (account.authMethod !== 'basic') return 'Continue with Google';
  try {
    await deps.enterpriseOidcService?.assertPasswordLoginAllowed({ email: account.email });
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 403) return 'Continue with enterprise SSO';
    throw error;
  }
  return null;
}

async function issueResetLink(deps, { account, lifetimeMs, requestedBy, intro }) {
  const now = nowOf(deps);
  const token = randomBytes(32).toString('base64url');
  const pending = await deps.passwordResetRepository.create({
    expiresAt: new Date(now.valueOf() + lifetimeMs),
    now,
    requestedBy,
    tokenHash: hashToken(token),
    userId: account.id,
  });
  // The token rides in the fragment, which browsers never send to a server or put in a Referer.
  const sent = await queueTemplate(deps, {
    recipientEmail: account.email,
    templateId: PASSWORD_RESET_TEMPLATE_ID,
    vars: {
      intro,
      lifetime: lifetimeMs >= ADMIN_RESET_LIFETIME_MS ? '24 hours' : '1 hour',
      name: account.name || 'there',
      resetUrl: `${appBase(deps)}/reset-password#${token}`,
    },
  });
  return { expiresAt: pending.expiresAt, sent };
}

/**
 * Self-service: emails a reset link if `email` belongs to an account with an Odin password.
 * The answer is the same whether or not the account exists, so the form reveals nothing.
 */
export async function requestPasswordReset(deps, { email }) {
  const account = await deps.authRepository.findUserByEmail(normalizeEmail(email));
  if (!account || account.loginDisabled) return { ok: true };
  if (await deps.mailRepository?.isOptedOut?.({ email: account.email })) return { ok: true };
  const method = await otherSignInMethod(deps, account);
  if (method) {
    await queueTemplate(deps, {
      recipientEmail: account.email,
      templateId: PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID,
      vars: { loginUrl: `${appBase(deps)}/login`, name: account.name || 'there', signInMethod: method },
    });
    return { ok: true };
  }
  await issueResetLink(deps, {
    account,
    intro: 'Someone asked to reset the password for your OdinPMP account. If it was you, set a new password with the link below.',
    lifetimeMs: SELF_RESET_LIFETIME_MS,
    requestedBy: null,
  });
  return { ok: true };
}

/**
 * A workspace admin sends a reset link to a member of their workspace, named by userId or email.
 * The admin never sees the link. Refuses accounts that have no Odin password to reset.
 */
export async function sendPasswordResetAsAdmin(deps, { admin, email, tenantId, userId }) {
  const account = userId
    ? await deps.authRepository.findUserById(userId)
    : await deps.authRepository.findUserByEmail(normalizeEmail(email));
  if (!account || !account.memberships?.some((membership) => membership.tenantId === tenantId)) {
    throw new HttpError(404, 'No member of this workspace has that user id or email.', { details: { code: 'user_not_found' } });
  }
  if (account.loginDisabled) throw new HttpError(409, `${account.email} cannot sign in, so it has no password to reset.`, { details: { code: 'login_disabled' } });
  const method = await otherSignInMethod(deps, account);
  if (method) {
    throw new HttpError(409, `${account.email} signs in with ${method === 'Continue with Google' ? 'Google' : 'enterprise SSO'} and has no OdinPMP password to reset.`, { details: { code: 'no_password' } });
  }
  if (await deps.mailRepository?.isOptedOut?.({ email: account.email })) {
    throw new HttpError(409, `Email to ${account.email} is blocked after an opt-out or a delivery failure.`, { details: { code: 'email_blocked' } });
  }
  const adminName = admin.name || admin.email || 'A workspace admin';
  const { expiresAt, sent } = await issueResetLink(deps, {
    account,
    intro: `${adminName}, an admin of your OdinPMP workspace, sent you this link to set a new password.`,
    lifetimeMs: ADMIN_RESET_LIFETIME_MS,
    requestedBy: admin.id,
  });
  if (!sent) throw new HttpError(503, 'The reset email could not be sent. Try again in a moment.', { details: { code: 'email_not_sent' } });
  return { email: account.email, expiresAt, name: account.name ?? '', ok: true, userId: account.id };
}

async function openLink(deps, token) {
  if (!deps.passwordResetRepository) throw new HttpError(410, LINK_UNUSABLE);
  const now = nowOf(deps);
  const pending = await deps.passwordResetRepository.findOpenByTokenHash({ now, tokenHash: hashToken(token) });
  if (!pending) throw new HttpError(410, LINK_UNUSABLE);
  const account = await deps.authRepository.findUserById(pending.userId);
  if (!account || account.loginDisabled || await otherSignInMethod(deps, account)) throw new HttpError(410, LINK_UNUSABLE);
  return { account, now, pending };
}

/** Before the form shows: the address the link belongs to, or 410 when it no longer works. */
export async function checkPasswordReset(deps, { token }) {
  const { account } = await openLink(deps, token);
  return { email: account.email, ok: true };
}

/** Sets the new password, ends every session of the account and tells its owner. */
export async function completePasswordReset(deps, { password, token }) {
  if (String(password ?? '').length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const { account, now, pending } = await openLink(deps, token);
  if (!await deps.passwordResetRepository.markUsed({ id: pending.id, now })) throw new HttpError(410, LINK_UNUSABLE);
  await deps.authRepository.setPasswordHash({ passwordHash: await bcrypt.hash(password, 10), userId: account.id });
  await deps.sessionsRepository?.killAllSessions?.({ userId: account.id });
  await queueTemplate(deps, {
    recipientEmail: account.email,
    templateId: PASSWORD_CHANGED_TEMPLATE_ID,
    vars: { forgotUrl: `${appBase(deps)}/forgot-password`, name: account.name || 'there' },
  });
  return { email: account.email, ok: true };
}
