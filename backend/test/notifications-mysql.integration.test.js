import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import mysql from 'mysql2/promise';

import { bootstrapMysqlSchema } from '../src/jobs/bootstrap-schema.lib.js';
import { createMysqlAuthRepository } from '../src/modules/auth/auth.repository.js';
import { createMysqlMailRepository } from '../src/modules/mail/mail.repository.js';
import { flushDueChatDigests } from '../src/modules/notifications/chat-digest.service.js';
import { createMysqlNotificationsRepository } from '../src/modules/notifications/notifications.repository.js';
import { createMysqlProjectsRepository } from '../src/modules/projects/projects.repository.js';
import { createMemoryLargeFileStorage } from './helpers/large-file-fixtures.js';

// Migration 0102_notifications on MySQL and the MySQL notifications repository: levels, records
// and collapsing through the open-collapse unique key, reading, the digest's claim and send on a
// fake clock, push subscriptions, focus, retention, thread authors, and that an assignment is
// observed only once its transaction commits. notifications.test.js covers the rules in memory.

const databaseUrl = String(process.env.ODIN_TEST_DATABASE_URL ?? '').trim();
const MINUTE = 60_000;

test('MySQL: 0102 notifications schema and repository', { skip: !databaseUrl, timeout: 560_000 }, async (t) => {
  const parsed = new URL(databaseUrl);
  const database = `${decodeURIComponent(parsed.pathname.slice(1)).slice(0, 36)}_notif_${process.pid}`;
  const connectionOptions = { host: parsed.hostname, password: decodeURIComponent(parsed.password), port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username) };
  const admin = await mysql.createConnection(connectionOptions);
  await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  const isolatedUrl = new URL(databaseUrl); isolatedUrl.pathname = `/${database}`;
  const pool = mysql.createPool(isolatedUrl.toString());
  try {
    const importer = await mysql.createConnection({ ...connectionOptions, database, multipleStatements: true });
    try { await importer.query(await readFile(new URL('../db/base-schema.sql', import.meta.url), 'utf8')); }
    finally { await importer.end(); }
    await bootstrapMysqlSchema({ executor: pool });
    // Running the migrations again changes nothing.
    await bootstrapMysqlSchema({ executor: pool });

    const repository = createMysqlNotificationsRepository({ pool });
    const tenantId = randomUUID();
    const mo = { id: randomUUID(), name: 'Mo Member' };
    const lena = { id: randomUUID(), name: 'Lena Lead' };
    const principal = { principalId: mo.id, principalType: 'user', tenantId };
    await pool.execute('INSERT INTO tenants (id, name) VALUES (?, ?)', [tenantId, 'Notify Tenant']);
    for (const person of [mo, lena]) {
      await pool.execute('INSERT INTO users (id, name, email, authentication_method_id) VALUES (?, ?, ?, 1)', [person.id, person.name, `${person.id}@acme.test`]);
      await pool.execute('INSERT INTO user_tenant (id, user_id, tenant_id, role) VALUES (?, ?, ?, ?)', [randomUUID(), person.id, tenantId, 'user']);
    }
    const [statuses] = await pool.execute('SELECT id FROM project_statuses ORDER BY id LIMIT 1');
    const projectId = randomUUID();
    await pool.execute('INSERT INTO projects (id, tenant_id, name, description, project_status, deleted) VALUES (?, ?, ?, ?, ?, 0)', [projectId, tenantId, 'Northwind rollout', '', statuses[0].id]);
    for (const person of [mo, lena]) await pool.execute('INSERT INTO user_project (id, user_id, project_id, role) VALUES (?, ?, ?, ?)', [randomUUID(), person.id, projectId, 'user']);
    const projectRepository = createMysqlProjectsRepository({ fileStorage: createMemoryLargeFileStorage(), pool });
    const general = await projectRepository.ensureGeneralChannel({ projectId, tenantId, userId: lena.id });

    await t.test('0102 adds the tables, with the open-collapse key on a generated column', async () => {
      const [tables] = await pool.execute("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('channel_notification_levels', 'notifications', 'chat_digest_deliveries', 'push_subscriptions', 'notification_focus') ORDER BY TABLE_NAME");
      assert.deepEqual(tables.map((row) => row.name), ['channel_notification_levels', 'chat_digest_deliveries', 'notification_focus', 'notifications', 'push_subscriptions']);
      const [generated] = await pool.execute("SELECT EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'open_collapse_key'");
      assert.match(generated[0].extra, /STORED GENERATED/);
      const [key] = await pool.execute("SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND INDEX_NAME = 'uq_notifications_open_collapse'");
      assert.equal(key[0].cols, 'tenant_id,principal_type,principal_id,open_collapse_key');
      const [migration] = await pool.execute("SELECT COUNT(*) AS count FROM schema_migrations WHERE id = '0102_notifications'");
      assert.equal(Number(migration[0].count), 1);
    });

    await t.test('levels: set, read, and back to the default', async () => {
      await repository.setChannelLevel({ ...principal, channelId: general.id, level: 'all' });
      await repository.setChannelLevel({ ...principal, channelId: general.id, level: 'off' });
      assert.deepEqual([...await repository.getChannelLevels({ ...principal, channelIds: [general.id, 'none'] })], [[general.id, 'off']]);
      assert.deepEqual([...await repository.listChannelLevels({ channelId: general.id })], [[`user:${mo.id}`, 'off']]);
      await repository.setChannelLevel({ ...principal, channelId: general.id, level: null });
      assert.equal((await repository.getChannelLevels({ ...principal, channelIds: [general.id] })).size, 0);
    });

    const at = (minutes) => new Date(Date.UTC(2026, 10, 14, 10, 0) + minutes * MINUTE);
    const watched = (minutes, postId, channelId = general.id) => repository.recordNotification({
      notification: { ...principal, actorId: lena.id, actorType: 'user', channelId, collapseKey: `channel:${channelId}`, digestAfter: at(minutes + 10), kind: 'channel_post', postId, projectId, summary: { actorName: 'Lena Lead', channelName: 'General', excerpt: postId, projectKind: 'delivery', projectName: 'Northwind rollout' } },
      now: at(minutes),
    });
    const captureDigests = (duringFirstSend) => {
      const sent = [];
      const flush = (minute, notificationsRepository = repository) => flushDueChatDigests({
        authRepository: createMysqlAuthRepository({ pool }), env: { mailFromAddress: 'noreply@odin.test', mailFromName: 'Odin' },
        frontendAppUrl: 'https://app.example/app', mailRepository: createMysqlMailRepository({ pool }),
        notificationsRepository, now: () => at(typeof minute === 'function' ? minute() : minute), projectRepository,
        transport: { async sendMail(message) {
          sent.push(message);
          if (sent.length === 1) await duringFirstSend?.(minute);
          return { messageId: 'fixture' };
        } },
      });
      return { flush, sent };
    };

    await t.test('collapsing: one unread row per channel, a new one once read, back into the digest once emailed', async () => {
      const first = await watched(0, 'post-1');
      const second = await watched(1, 'post-2');
      assert.equal(first.created, true);
      assert.equal(second.created, false);
      assert.equal(second.notification.id, first.notification.id);
      assert.deepEqual([second.notification.collapseCount, second.notification.postId, second.notification.digestAfter], [2, 'post-2', at(10).toISOString()], 'joins the digest when the first post would');
      assert.equal(await repository.countUnread(principal), 1);
      assert.deepEqual(await repository.markNotificationsRead({ ...principal, channelId: general.id, now: at(2) }), [first.notification.id]);
      assert.equal((await repository.getNotification({ ...principal, id: first.notification.id })).digestState, 'read');
      const third = await watched(3, 'post-3');
      assert.equal(third.created, true, 'a read row no longer collapses');
      assert.deepEqual((await repository.listNotifications({ ...principal })).map((row) => row.postId), ['post-3', 'post-2']);
      assert.deepEqual(await repository.markNotificationsRead({ ...principal, all: true, now: at(4) }), [third.notification.id]);
    });

    await t.test('the digest: due after the quiet period, claimed, sent once, with items read meanwhile left out', async () => {
      await pool.execute('DELETE FROM notifications');
      const one = await watched(0, 'post-a');
      const mention = await repository.recordNotification({ notification: { ...principal, actorId: lena.id, actorType: 'user', channelId: general.id, digestAfter: at(15), kind: 'mention', postId: 'post-b', projectId, summary: { actorName: 'Lena Lead', channelName: 'General', excerpt: 'take a look', projectKind: 'delivery', projectName: 'Northwind rollout' } }, now: at(5) });
      const readFirst = await repository.recordNotification({ notification: { ...principal, actorId: lena.id, actorType: 'user', channelId: general.id, digestAfter: at(16), kind: 'mention', postId: 'post-c', projectId, summary: { actorName: 'Lena Lead', excerpt: 'already seen' } }, now: at(6) });
      await repository.markNotificationsRead({ ...principal, ids: [readFirst.notification.id], now: at(7) });
      assert.deepEqual(await repository.listDueChatDigests({ dueBefore: new Date(at(30).getTime() - 20 * MINUTE), now: at(30) }), [], 'the mention joined 15 minutes ago');
      const due = await repository.listDueChatDigests({ dueBefore: new Date(at(36).getTime() - 20 * MINUTE), now: at(36) });
      assert.deepEqual(due.map((row) => row.principalId), [mo.id]);

      const sent = [];
      const deps = {
        authRepository: createMysqlAuthRepository({ pool }), env: { mailFromAddress: 'noreply@odin.test', mailFromName: 'Odin' }, frontendAppUrl: 'https://app.example/app', mailRepository: createMysqlMailRepository({ pool }),
        notificationsRepository: repository, now: () => at(36), projectRepository, transport: { async sendMail(message) { sent.push(message); return { messageId: 'm-1' }; } },
      };
      const summary = await flushDueChatDigests(deps);
      assert.equal(summary.sent, 1, JSON.stringify(summary));
      assert.equal(sent[0].to, `${mo.id}@acme.test`);
      assert.equal(sent[0].subject, "2 things you haven't seen in Odin");
      assert.doesNotMatch(sent[0].html, /already seen/);
      const states = await Promise.all([one, mention, readFirst].map((entry) => repository.getNotification({ ...principal, id: entry.notification.id })));
      assert.deepEqual(states.map((row) => row.digestState), ['sent', 'sent', 'read']);
      assert.ok(states[0].digestDeliveryId && states[0].digestSentAt);
      assert.equal(await repository.getChatDigest(principal), null, 'the delivery row is gone once sent');
      assert.equal((await flushDueChatDigests({ ...deps, now: () => at(90) })).due, 0, 'sent once');

      // A collapsed row that was emailed goes back into the digest with a new post.
      await watched(100, 'post-d');
      const reopened = await repository.getNotification({ ...principal, id: one.notification.id });
      assert.deepEqual([reopened.digestState, reopened.digestAfter, reopened.collapseCount], ['pending', at(110).toISOString(), 2]);

      // Claims are exclusive while their lease runs.
      const claimed = await repository.claimChatDigest({ ...principal, dueBefore: at(115), leaseUntil: at(200), now: at(135) });
      assert.ok(claimed?.claimToken);
      assert.equal(await repository.claimChatDigest({ ...principal, dueBefore: at(115), leaseUntil: at(200), now: at(136) }), null);
      assert.deepEqual(await repository.listDueChatDigests({ dueBefore: at(116), now: at(136) }), [], 'a claimed digest is not listed');
      const released = await repository.releaseChatDigest({ ...principal, claimToken: claimed.claimToken, deliveryId: claimed.deliveryId, now: at(137), released: [{ id: one.notification.id, reason: 'test release' }] });
      assert.equal(released.fenced, false);
      const after = await repository.getNotification({ ...principal, id: one.notification.id });
      assert.deepEqual([after.digestState, after.digestError], ['released', 'test release']);
    });

    await t.test('a recent post in another channel delays the claim, including under the send lock', async () => {
      await pool.execute('DELETE FROM notifications');
      const first = await watched(0, 'first');
      const dueAt = (minute) => ({ ...principal, dueBefore: at(minute - 20), now: at(minute) });
      const claim = await repository.claimChatDigest({ ...dueAt(31), leaseUntil: at(40) });
      await watched(31, 'second', randomUUID());
      const begun = await repository.beginChatDigestSend({ ...dueAt(32), ...claim, leaseUntil: at(40), sendCounts: new Map([[first.notification.id, 1]]) });
      assert.deepEqual(begun, { ok: false, reason: 'not-due' });
      assert.deepEqual(await repository.listDueChatDigests(dueAt(32)), []);
      assert.equal(await repository.claimChatDigest({ ...dueAt(32), leaseUntil: at(40) }), null);
      assert.equal((await repository.listDueChatDigests(dueAt(52))).length, 1);
      assert.equal((await repository.listChatDigestItems(dueAt(52))).length, 2);
    });

    await t.test('a failed batch stays in the next count and a legacy batch never repeats the bell total', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      const { notification } = await watched(0, 'first');
      await watched(1, 'second');
      const claim = await repository.claimChatDigest({ ...principal, now: at(31), dueBefore: at(11), leaseUntil: at(40) });
      await repository.failChatDigestAttempt({ ...principal, ...claim, now: at(32), error: 'SMTP unavailable', itemIds: [notification.id], maxAttempts: 1 });
      await watched(33, 'after recovery');
      assert.equal((await flush(64)).sent, 1);
      assert.equal(sent[0].subject, '3 new posts in #General (Northwind rollout)');
      await watched(65, 'before upgrade');
      await pool.execute("UPDATE notifications SET summary_json = JSON_REMOVE(summary_json, '$.digestBaseCount') WHERE id = ?", [notification.id]);
      await watched(66, 'after upgrade');
      assert.equal((await flush(96)).sent, 1);
      assert.equal(sent[1].subject, 'Lena Lead posted in #General (Northwind rollout)');
      assert.match(sent[1].html, /after upgrade/);
      await watched(97, 'next');
      await watched(98, 'last');
      assert.equal((await flush(128)).sent, 1);
      assert.equal(sent[2].subject, '2 new posts in #General (Northwind rollout)');
    });

    const postDuringChecks = (post) => {
      let reads = 0;
      return {
        ...repository,
        async listChatDigestItems(args) {
          if (++reads === 2) await post(120, 'during rendering');
          return repository.listChatDigestItems(args);
        },
        async beginChatDigestSend(args) {
          await post(120, 'before the send lock');
          return repository.beginChatDigestSend(args);
        },
      };
    };

    await t.test('posts during the final checks cannot push a busy channel beyond the cap', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      await watched(0, 'first');
      await watched(119, 'last in this email');
      assert.equal((await flush(120, postDuringChecks(watched))).sent, 1);
      assert.match(sent[0].html, /last in this email/);
      assert.doesNotMatch(sent[0].html, /during rendering|before the send lock/);
      assert.equal((await flush(151)).sent, 1);
      assert.equal(sent[1].subject, '2 new posts in #General (Northwind rollout)');
      assert.match(sent[1].html, /before the send lock/);
    });

    await t.test('a new direct message during the final checks stays for the next email without delaying a capped channel', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      const conversationId = randomUUID();
      const direct = (minute, excerpt) => repository.recordNotification({
        notification: { ...principal, actorId: lena.id, actorType: 'user', conversationId, collapseKey: `dm:${conversationId}`,
          digestAfter: at(minute + 10), kind: 'direct_message', summary: { actorName: 'Lena Lead', excerpt } },
        now: at(minute),
      });
      await watched(0, 'first');
      await direct(89, 'earlier direct message');
      await watched(119, 'latest channel post');
      assert.equal((await flush(120, postDuringChecks(direct))).sent, 1);
      assert.match(sent[0].html, /latest channel post/);
      assert.match(sent[0].html, /earlier direct message/);
      assert.doesNotMatch(sent[0].html, /during rendering|before the send lock/);
      assert.equal((await flush(149)).due, 0);
      assert.equal((await flush(151)).sent, 1);
      assert.equal(sent[1].subject, '2 new direct messages');
      assert.match(sent[1].html, /before the send lock/);
    });

    const flushAcrossThreshold = (flush) => {
      let minute = 120;
      const advancing = {
        ...repository,
        async listChatDigestItems(args) {
          const items = await repository.listChatDigestItems(args);
          minute = 120.1;
          return items;
        },
      };
      return flush(() => minute, advancing);
    };

    await t.test('another channel joining during rendering does not stop a capped email', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      await watched(0, 'first');
      await watched(110.05, 'joining during rendering', randomUUID());
      await watched(119, 'capped channel');
      assert.equal((await flushAcrossThreshold(flush)).sent, 1);
      assert.match(sent[0].html, /capped channel/);
      assert.doesNotMatch(sent[0].html, /joining during rendering/);
      assert.equal((await flush(141)).sent, 1);
      assert.match(sent[1].html, /joining during rendering/);
    });

    await t.test('a mention crossing its unread threshold during rendering waits for the next email', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      const mention = (minute, excerpt) => repository.recordNotification({
        notification: { ...principal, actorId: lena.id, actorType: 'user', channelId: general.id, kind: 'mention',
          projectId, digestAfter: at(minute + 10), summary: { actorName: 'Lena Lead', channelName: 'General', excerpt } },
        now: at(minute),
      });
      await watched(0, 'first');
      await mention(89.5, 'earlier mention');
      await mention(110.05, 'later mention');
      await watched(119, 'capped channel');
      assert.equal((await flushAcrossThreshold(flush)).sent, 1);
      assert.match(sent[0].html, /capped channel/);
      assert.match(sent[0].html, /earlier mention/);
      assert.doesNotMatch(sent[0].html, /later mention/);
      assert.equal((await flush(139)).due, 0);
      assert.equal((await flush(141)).sent, 1);
      assert.match(sent[1].html, /later mention/);
    });

    await t.test('reading a prepared channel during rendering still stops the email at the cap', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests();
      await watched(0, 'first');
      await watched(119, 'read before delivery');
      const readDuringRender = {
        ...repository,
        async listChatDigestItems(args) {
          const items = await repository.listChatDigestItems(args);
          await repository.markNotificationsRead({ ...principal, channelId: general.id, now: at(120) });
          return items;
        },
      };
      assert.equal((await flush(120, readDuringRender)).deferred, 1);
      assert.equal(sent.length, 0);
      assert.equal((await flush(151)).due, 0);
    });

    await t.test('watched channel digests wait for quiet, cap the wait and count only posts in this email', async () => {
      await pool.execute('DELETE FROM notifications');
      const { flush, sent } = captureDigests(async (minute) => {
        await watched(minute, 'during-send');
        await watched(minute + 0.1, 'still sending');
      });
      const first = await watched(0, 'first');
      for (let minute = 10; minute < 120; minute += 10) {
        await watched(minute, 'post-' + minute);
        assert.equal((await flush(minute + 1)).due, 0);
      }
      assert.equal((await flush(120)).sent, 1);
      assert.equal(sent[0].subject, '12 new posts in #General (Northwind rollout)');
      const pending = await repository.getNotification({ ...principal, id: first.notification.id });
      assert.equal(pending.digestAfter, at(130).toISOString());
      await watched(145, 'after-send');
      assert.equal((await flush(151)).due, 0);
      assert.equal((await flush(166)).sent, 1);
      assert.equal(sent[1].subject, '3 new posts in #General (Northwind rollout)');
      await watched(180, 'reopened');
      await watched(181, 'last');
      assert.equal((await flush(212)).sent, 1);
      assert.equal(sent[2].subject, '2 new posts in #General (Northwind rollout)');
      const row = await repository.getNotification({ ...principal, id: first.notification.id });
      assert.deepEqual([row.collapseCount, row.digestState], [17, 'sent']);
    });

    await t.test('push subscriptions: one row per endpoint, taken over by whoever subscribes last, expired on 410', async () => {
      const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
      const keys = { auth: 'auth-secret-1', p256dh: 'p'.repeat(87) };
      const first = await repository.savePushSubscription({ endpoint, keys, principalId: mo.id, principalType: 'user', userAgent: 'Safari' });
      const again = await repository.savePushSubscription({ endpoint, keys: { ...keys, auth: 'auth-secret-2' }, principalId: lena.id, principalType: 'user', userAgent: 'Safari' });
      assert.equal(again.id, first.id);
      assert.equal(again.principalId, lena.id);
      assert.deepEqual(await repository.listPushSubscriptions({ principalId: mo.id, principalType: 'user' }), []);
      assert.equal((await repository.listPushSubscriptions({ principalId: lena.id, principalType: 'user' }))[0].keys.auth, 'auth-secret-2');
      await repository.touchPushSubscription({ id: first.id });
      await repository.expirePushSubscription({ id: first.id });
      assert.deepEqual(await repository.listPushSubscriptions({ principalId: lena.id, principalType: 'user' }), []);
      assert.equal(await repository.removePushSubscription({ endpoint, principalId: mo.id, principalType: 'user' }), false, 'only the owner removes it');
      assert.equal(await repository.removePushSubscription({ endpoint, principalId: lena.id, principalType: 'user' }), true);
    });

    await t.test('focus: a heartbeat holds until it runs out or the tab blurs', async () => {
      await repository.setFocus({ clientId: 'tab-1', focusedUntil: at(1), principalId: mo.id, principalType: 'user' });
      assert.equal(await repository.isFocused({ now: at(0), principalId: mo.id, principalType: 'user' }), true);
      assert.equal(await repository.isFocused({ now: at(2), principalId: mo.id, principalType: 'user' }), false);
      await repository.setFocus({ clientId: 'tab-1', focusedUntil: at(5), principalId: mo.id, principalType: 'user' });
      await repository.clearFocus({ clientId: 'tab-1', principalId: mo.id, principalType: 'user' });
      assert.equal(await repository.isFocused({ now: at(0), principalId: mo.id, principalType: 'user' }), false);
    });

    await t.test('retention: rows with no activity in 90 days go', async () => {
      await pool.execute('DELETE FROM notifications');
      await watched(0, 'old');
      await repository.recordNotification({ notification: { ...principal, actorId: lena.id, actorType: 'user', digestAfter: null, kind: 'mention', summary: {} }, now: at(60 * 24 * 60) });
      await repository.setFocus({ clientId: 'stale', focusedUntil: at(0), principalId: mo.id, principalType: 'user' });
      assert.equal(await repository.purgeNotifications({ before: at(30 * 24 * 60), now: at(91 * 24 * 60) }), 1);
      assert.equal((await repository.listNotifications(principal)).length, 1);
      const [focus] = await pool.execute('SELECT COUNT(*) AS count FROM notification_focus');
      assert.equal(Number(focus[0].count), 0);
    });

    await t.test('thread authors, and assignments observed only after their transaction commits', async () => {
      const root = await projectRepository.createPost({ post: { authorId: mo.id, authorType: 'user', body: 'Root', projectId, targetId: general.id, targetType: 'channel', tenantId } });
      for (const author of [lena, lena, mo]) await projectRepository.createPost({ post: { authorId: author.id, authorType: 'user', body: 'Reply', parentId: root.id, projectId, targetId: general.id, targetType: 'channel', tenantId } });
      assert.deepEqual((await projectRepository.listThreadAuthors({ parentId: root.id, tenantId })).map((row) => row.authorId).sort(), [lena.id, mo.id].sort());

      const seen = [];
      const stop = projectRepository.observeItemRevisions((revision) => { seen.push(revision); });
      t.after(stop);
      const user = { id: lena.id, memberships: [{ role: 'user', tenantId }], name: lena.name };
      const created = await projectRepository.createProjectItem({ input: { item: { assigneeId: mo.id, name: 'Draft the SOW' }, itemType: 'epic', parentId: null }, projectId, tenantId, user });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const revision = seen.find((entry) => entry.itemId === (created.item?.id ?? created.id));
      assert.ok(revision, JSON.stringify(seen.map((entry) => entry.itemId)));
      assert.equal(revision.after.node.assigneeId, mo.id);
      const [rows] = await pool.execute('SELECT COUNT(*) AS count FROM project_item_revisions WHERE item_id = ?', [revision.itemId]);
      assert.equal(Number(rows[0].count) >= 1, true, 'committed before the observer ran');
    });
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  }
});
