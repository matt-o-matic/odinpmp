import assert from 'node:assert/strict';
import test from 'node:test';
import mysql from 'mysql2/promise';

import { createMysqlPasswordResetRepository } from '../src/modules/auth/password-reset.js';
import { applyMysqlMigrations } from './helpers/mysql-migrations.js';

const databaseUrl = String(process.env.ODIN_TEST_DATABASE_URL ?? '').trim();
test('MySQL password reset links open once, expire, and using one voids the account\'s others', { skip: !databaseUrl, timeout: 30_000 }, async () => {
  const pool = mysql.createPool(databaseUrl);
  try {
    await applyMysqlMigrations(pool, ['0111_password_reset_requests']);
    await pool.execute('DELETE FROM password_reset_requests WHERE user_id IN (?, ?)', ['reset-user-1', 'reset-user-2']);
    const repository = createMysqlPasswordResetRepository({ pool });
    const now = new Date('2026-12-01T12:00:00.000Z');
    const hour = new Date(now.valueOf() + 60 * 60 * 1000);
    const first = await repository.create({ expiresAt: hour, now, requestedBy: null, tokenHash: 'a'.repeat(64), userId: 'reset-user-1' });
    const second = await repository.create({ expiresAt: hour, now, requestedBy: 'admin-1', tokenHash: 'b'.repeat(64), userId: 'reset-user-1' });
    const other = await repository.create({ expiresAt: hour, now, requestedBy: null, tokenHash: 'c'.repeat(64), userId: 'reset-user-2' });

    assert.equal((await repository.findOpenByTokenHash({ now, tokenHash: 'b'.repeat(64) })).requestedBy, 'admin-1');
    assert.equal(await repository.findOpenByTokenHash({ now: new Date(hour.valueOf() + 1), tokenHash: 'a'.repeat(64) }), null, 'expired');
    assert.equal(await repository.markUsed({ id: second.id, now: new Date(hour.valueOf() + 1) }), false, 'an expired link cannot be used');

    assert.equal(await repository.markUsed({ id: second.id, now }), true);
    assert.equal(await repository.markUsed({ id: second.id, now }), false, 'once only');
    assert.equal(await repository.findOpenByTokenHash({ now, tokenHash: 'a'.repeat(64) }), null, 'the account\'s other link is void');
    assert.equal(await repository.markUsed({ id: first.id, now }), false);
    assert.equal((await repository.findOpenByTokenHash({ now, tokenHash: 'c'.repeat(64) })).id, other.id, 'another account\'s link still works');
  } finally {
    await pool.execute('DELETE FROM password_reset_requests WHERE user_id IN (?, ?)', ['reset-user-1', 'reset-user-2']).catch(() => {});
    await pool.end();
  }
});
