import assert from 'node:assert/strict';
import test from 'node:test';

import request from 'supertest';

import { createApp } from '../src/app.js';
import { createTokenService } from '../src/lib/auth/token-service.js';
import { createInMemoryAuthRepository } from '../src/modules/auth/auth.repository.js';
import { createInMemoryPasswordResetRepository } from '../src/modules/auth/password-reset.js';
import { createPasswordResetRateLimiter } from '../src/modules/auth/password-reset.routes.js';
import { createInMemoryMailRepository } from '../src/modules/mail/mail.repository.js';
import {
  PASSWORD_CHANGED_TEMPLATE_ID,
  PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID,
  PASSWORD_RESET_TEMPLATE_ID,
} from '../src/modules/mail/password-reset.templates.js';
import { createInMemorySessionsRepository } from '../src/modules/sessions/sessions.repository.js';
import { requireMcpRouteAccess } from '../src/mcp/route-access.js';

// Password resets: a forgotten password is reset from a link emailed to the account's own
// address, asked for on the sign-in page or sent by a workspace admin (or an agent for them).

const PASSWORD = 'Secret123!';

async function createResetApp({ limiter = null } = {}) {
  const users = [
    { authMethod: 'basic', email: 'grace@acme.com', id: 'user-grace', memberships: [{ role: 'user', tenantId: 'tenant-acme' }], name: 'Grace Hopper', password: PASSWORD },
    { authMethod: 'basic', email: 'ada@acme.com', id: 'user-ada', memberships: [{ role: 'admin', tenantId: 'tenant-acme' }], name: 'Ada Lovelace', password: PASSWORD },
    { authMethod: 'google', email: 'linus@acme.com', id: 'user-linus', memberships: [{ role: 'user', tenantId: 'tenant-acme' }], name: 'Linus Google' },
    { authMethod: 'basic', email: 'kay@other.com', id: 'user-kay', memberships: [{ role: 'user', tenantId: 'tenant-other' }], name: 'Kay Other', password: PASSWORD },
  ];
  const authRepository = await createInMemoryAuthRepository({
    disableDemoUser: true,
    tenants: [{ domains: ['acme.com'], id: 'tenant-acme', name: 'Acme' }, { domains: ['other.com'], id: 'tenant-other', name: 'Other' }],
    users,
  });
  const tokenService = createTokenService({ issuer: 'odinpmp-test', secret: 'password-reset-secret' });
  const sessionsRepository = createInMemorySessionsRepository();
  const mailRepository = createInMemoryMailRepository();
  const passwordResetRepository = createInMemoryPasswordResetRepository();
  const clock = { now: new Date('2026-12-01T12:00:00.000Z') };
  const app = createApp({
    authRepository, frontendAppUrl: 'http://localhost:5173/app', mailRepository, passwordResetClock: () => clock.now,
    passwordResetRateLimiter: limiter ?? createPasswordResetRateLimiter({ limits: { checksPerIp: { capacity: 1000, refillPerSecond: 1 }, requestsPerEmail: { capacity: 1000, refillPerSecond: 1 }, requestsPerIp: { capacity: 1000, refillPerSecond: 1 } } }),
    passwordResetRepository, sessionsRepository, tokenService,
  });
  async function signIn(userId) {
    const stored = await authRepository.findUserById(userId);
    const { role, tenantId } = stored.memberships[0];
    const token = tokenService.signSessionToken({ email: stored.email, id: stored.id, name: stored.name, role, scopes: [`T${tenantId}-${role}`], tenantId });
    await sessionsRepository.createSession({ expiryDate: new Date(tokenService.verifySessionToken(token).exp * 1000), token, userId: stored.id });
    return `Bearer ${token}`;
  }
  const mails = (templateId) => mailRepository.state.queue.filter((row) => row.templateId === templateId);
  const linkIn = (mail) => mail?.body.match(/reset-password#([A-Za-z0-9_-]+)/)?.[1] ?? null;
  const lastLink = () => linkIn(mails(PASSWORD_RESET_TEMPLATE_ID).at(-1));
  const ask = (email) => request(app).post('/api/auth/password-reset/request').send({ email });
  const check = (token) => request(app).post('/api/auth/password-reset/check').send({ token });
  const complete = (token, password) => request(app).post('/api/auth/password-reset/complete').send({ password, token });
  const login = (email, password) => request(app).post('/api/auth/login').set('X-Auth-Response', 'bearer').send({ email, password });
  const adminSend = (authorization, body) => request(app).post('/api/tenants/password-resets').set('Authorization', authorization).send(body);
  return { adminSend, app, ask, check, clock, complete, lastLink, login, mails, signIn };
}

test('a forgotten password is reset from the emailed link, which signs the account out everywhere', async () => {
  const { app, ask, check, complete, lastLink, login, mails, signIn } = await createResetApp();
  const existingSession = await signIn('user-grace');

  const asked = await ask('Grace@Acme.com');
  assert.equal(asked.status, 202, JSON.stringify(asked.body));
  assert.deepEqual(asked.body, { ok: true });
  const [mail] = mails(PASSWORD_RESET_TEMPLATE_ID);
  assert.equal(mail.recipientEmail, 'grace@acme.com');
  assert.match(mail.body, /Someone asked to reset the password/);
  assert.match(mail.body, /expires in 1 hour/);
  const token = lastLink();
  assert.ok(token);

  const checked = await check(token);
  assert.equal(checked.status, 200);
  assert.equal(checked.body.email, 'grace@acme.com');

  assert.equal((await complete(token, 'short')).status, 400, 'too short');
  const done = await complete(token, 'NewSecret456!');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.email, 'grace@acme.com');

  assert.equal((await login('grace@acme.com', PASSWORD)).status, 401, 'the old password stops working');
  assert.equal((await login('grace@acme.com', 'NewSecret456!')).status, 200, 'the new one works');
  assert.equal((await request(app).get('/api/auth/me').set('Authorization', existingSession)).status, 401, 'earlier sessions end');
  assert.equal((await complete(token, 'Another789!')).status, 410, 'the link works once');
  assert.equal((await check(token)).status, 410);
  const [notice] = mails(PASSWORD_CHANGED_TEMPLATE_ID);
  assert.equal(notice.recipientEmail, 'grace@acme.com');
  assert.doesNotMatch(notice.body, /reset-password#/);
});

test('the request answers the same for unknown emails and accounts without a password', async () => {
  const { ask, mails } = await createResetApp();
  const unknown = await ask('nobody@acme.com');
  const google = await ask('linus@acme.com');
  assert.equal(unknown.status, 202);
  assert.equal(google.status, 202);
  assert.deepEqual(unknown.body, google.body);
  assert.equal(mails(PASSWORD_RESET_TEMPLATE_ID).length, 0);
  const [note] = mails(PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID);
  assert.equal(note.recipientEmail, 'linus@acme.com');
  assert.match(note.body, /Continue with Google/);
  assert.equal(mails(PASSWORD_RESET_NO_PASSWORD_TEMPLATE_ID).length, 1, 'nothing for the unknown address');
});

test('a link stops working after an hour, and using one link voids the others', async () => {
  const { ask, check, clock, complete, lastLink } = await createResetApp();
  await ask('grace@acme.com');
  const expired = lastLink();
  clock.now = new Date(clock.now.valueOf() + 61 * 60 * 1000);
  assert.equal((await check(expired)).status, 410);

  await ask('grace@acme.com');
  const first = lastLink();
  await ask('grace@acme.com');
  const second = lastLink();
  assert.equal((await complete(second, 'NewSecret456!')).status, 200);
  assert.equal((await complete(first, 'Another789!')).status, 410);
});

test('requests are limited per email address', async () => {
  const limiter = createPasswordResetRateLimiter({ limits: { checksPerIp: { capacity: 100, refillPerSecond: 0 }, requestsPerEmail: { capacity: 2, refillPerSecond: 0 }, requestsPerIp: { capacity: 100, refillPerSecond: 0 } } });
  const { ask } = await createResetApp({ limiter });
  assert.equal((await ask('nobody@acme.com')).status, 202);
  assert.equal((await ask('nobody@acme.com')).status, 202);
  const limited = await ask('nobody@acme.com');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.details.code, 'rate_limited');
});

test('a workspace admin sends a member a reset link that lasts 24 hours', async () => {
  const { adminSend, check, clock, lastLink, mails, signIn } = await createResetApp();
  const admin = await signIn('user-ada');

  const sent = await adminSend(admin, { email: 'grace@acme.com' });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.userId, 'user-grace');
  assert.equal(sent.body.expiresAt, '2026-12-02T12:00:00.000Z');
  assert.equal(sent.body.token, undefined, 'the admin never gets the link');
  const [mail] = mails(PASSWORD_RESET_TEMPLATE_ID);
  assert.equal(mail.recipientEmail, 'grace@acme.com');
  assert.match(mail.body, /Ada Lovelace, an admin of your OdinPMP workspace/);
  assert.match(mail.body, /expires in 24 hours/);

  clock.now = new Date(clock.now.valueOf() + 23 * 60 * 60 * 1000);
  assert.equal((await check(lastLink())).status, 200);

  assert.equal((await adminSend(admin, { userId: 'user-grace' })).status, 202, 'by user id too');
});

test('admin resets are refused for non-admins, other workspaces and accounts without a password', async () => {
  const { adminSend, signIn } = await createResetApp();
  const admin = await signIn('user-ada');
  assert.equal((await adminSend(await signIn('user-grace'), { email: 'ada@acme.com' })).status, 403);
  const elsewhere = await adminSend(admin, { email: 'kay@other.com' });
  assert.equal(elsewhere.status, 404);
  assert.equal(elsewhere.body.details.code, 'user_not_found');
  const google = await adminSend(admin, { email: 'linus@acme.com' });
  assert.equal(google.status, 409);
  assert.equal(google.body.details.code, 'no_password');
  assert.equal((await adminSend(admin, { email: 'grace@acme.com', userId: 'user-grace' })).status, 400, 'one of the two');
});

test('an MCP grant reaches the admin reset only when it covers every project and names one member', () => {
  const allowed = (grant, body) => {
    try {
      requireMcpRouteAccess({ body, method: 'POST', originalUrl: '/api/tenants/password-resets' }, grant);
      return 'allowed';
    } catch (error) {
      return error.statusCode;
    }
  };
  const write = { projectIds: [], scopes: ['projects.read', 'projects.write'] };
  assert.equal(allowed(write, { email: 'grace@acme.com' }), 'allowed');
  assert.equal(allowed(write, { userId: 'user-grace' }), 'allowed');
  assert.equal(allowed(write, { email: 'grace@acme.com', userId: 'user-grace' }), 403);
  assert.equal(allowed({ projectIds: [], scopes: ['projects.read'] }, { email: 'grace@acme.com' }), 403);
  assert.equal(allowed({ projectIds: ['project-1'], scopes: ['projects.read', 'projects.write'] }, { email: 'grace@acme.com' }), 404);
});
