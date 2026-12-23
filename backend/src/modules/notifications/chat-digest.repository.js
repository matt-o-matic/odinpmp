import { randomUUID } from 'node:crypto';

import { NOTIFICATION_COLUMNS, UNSEEN_DELAY_MS, iso, notificationFromRow } from './notification-rows.js';

// The rolled-up chat email's durable state, on the notifications themselves and
// chat_digest_deliveries (migration 0102). It mirrors
// requirements/mentions/mentions.repository.js, which holds the same digest for requirements
// mentions:
//
// - An item is a notification whose digest_state is 'pending', that is still unread, and whose
//   digest_after (created_at plus the unseen delay) has passed: it has joined the digest.
// - Ordinary channel posts wait for quiet across watched channels, up to two hours.
//   Other notifications keep their own schedule. Combine the groups when both are due.
// - A sender claims the person's delivery row with a token and a lease; each later step is a
//   compare-and-set on that token, so an owner whose lease expired is fenced out. Nothing is
//   marked sent unless it was in the email that went out, and the items and the deadline are
//   checked again under lock right before sending.
// - Releasing an item (the person opted out, lost access, has no email) is final, and only a
//   live owner may release. Lock order: notification rows first, then the delivery row.
//
// A recipient is { tenantId, principalType, principalId }.

const time = (value) => (value ? new Date(value).getTime() : 0);
const recipientKey = ({ principalId, principalType, tenantId }) => JSON.stringify([tenantId, principalType, String(principalId)]);
const placeholders = (values) => values.map(() => '?').join(', ');
const CHANNEL_WAIT_MS = 2 * 60 * 60_000 - UNSEEN_DELAY_MS;
const live = (delivery, now) => Boolean(delivery) && time(delivery.claimedUntil) > time(now);
const isCandidate = (row, now) => row.digestState === 'pending' && !row.readAt && row.digestAfter
  && (row.kind === 'channel_post' || time(row.digestAfter) <= time(now));

// digestAfter stays tied to the first post of the current batch. updatedAt moves with
// every post. Keep the same rules in the SQL candidate query and under the send lock.
function dueItems(items, dueBefore, now) {
  if (!dueBefore) return items.filter((item) => time(item.digestAfter) <= time(now));
  const quietBefore = time(dueBefore);
  let firstJoin = Infinity;
  let latestPost = 0;
  let otherQuiet = true;
  for (const item of items) {
    if (item.kind === 'channel_post') {
      firstJoin = Math.min(firstJoin, time(item.digestAfter));
      latestPost = Math.max(latestPost, time(item.updatedAt));
    } else {
      otherQuiet &&= time(item.digestAfter) < quietBefore;
    }
  }
  // A new channel restarts the wait immediately, even before its own unread delay expires.
  const channelDue = Math.max(firstJoin, latestPost) < quietBefore || firstJoin + CHANNEL_WAIT_MS <= time(now);
  return items.filter((item) => item.kind === 'channel_post' ? channelDue && time(item.digestAfter) <= time(now) : otherQuiet);
}

function nextBatchAfter(row, count, preparedAt) {
  // Only the latest post time survives a collapse. If several arrived during
  // rendering or delivery, bound the wait from when we read the batch.
  const first = row.collapseCount === count + 1 ? time(row.updatedAt) : Math.min(time(preparedAt), time(row.updatedAt));
  return new Date(first + UNSEEN_DELAY_MS);
}

function stillCurrent(items, sendCounts) {
  const current = new Map(items.map((row) => [row.id, row]));
  return [...sendCounts].every(([id, count]) => {
    const row = current.get(id);
    if (!row || Number(row.summary.digestBaseCount ?? 0) >= count) return false;
    // If a channel or direct conversation is still due, send the prepared
    // posts and leave any newer ones for the next email.
    return row.collapseCount === count || (row.collapseKey && row.collapseCount > count);
  });
}

export function createInMemoryChatDigestMethods({ state }) {
  state.digestDeliveries ??= new Map();
  const clone = (value) => structuredClone(value);
  const itemsOf = (recipient, now) => state.notifications.filter((row) => recipientKey(row) === recipientKey(recipient) && isCandidate(row, now));
  const owned = (deliveryId, claimToken) => [...state.digestDeliveries.values()].find((row) => row.id === deliveryId && row.claimToken === claimToken) ?? null;
  const release = (recipient, released) => {
    const reasons = new Map(released.map((entry) => [entry.id, entry.reason]));
    for (const row of state.notifications) {
      if (recipientKey(row) === recipientKey(recipient) && row.digestState === 'pending' && reasons.has(row.id)) Object.assign(row, { digestError: reasons.get(row.id), digestState: 'released' });
    }
  };

  return {
    async listDueChatDigests({ dueBefore, limit = 50, now }) {
      const groups = new Map();
      for (const row of state.notifications) {
        if (!isCandidate(row, now)) continue;
        const key = recipientKey(row);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
      }
      return [...groups.entries()]
        .filter(([key, rows]) => {
          const delivery = state.digestDeliveries.get(key);
          const waiting = delivery && (time(delivery.claimedUntil) > time(now) || time(delivery.nextAttemptAt) > time(now));
          return !waiting && dueItems(rows, dueBefore, now).length;
        })
        .map(([, rows]) => {
          const { principalId, principalType, tenantId } = rows[0];
          const lastJoinedAt = rows.reduce((last, row) => row.digestAfter > last ? row.digestAfter : last, '');
          return { lastJoinedAt, principalId, principalType, tenantId };
        })
        .sort((left, right) => time(left.lastJoinedAt) - time(right.lastJoinedAt))
        .slice(0, limit);
    },

    async listChatDigestItems({ dueBefore, now, ...recipient }) {
      return dueItems(itemsOf(recipient, now), dueBefore, now).map(clone).sort((left, right) => time(left.createdAt) - time(right.createdAt));
    },

    async claimChatDigest({ dueBefore, leaseUntil, now, ...recipient }) {
      const key = recipientKey(recipient);
      const items = itemsOf(recipient, now);
      if (!items.length) {
        state.digestDeliveries.delete(key);
        return null;
      }
      if (!dueItems(items, dueBefore, now).length) return null;
      const existing = state.digestDeliveries.get(key);
      if (existing && (time(existing.claimedUntil) > time(now) || time(existing.nextAttemptAt) > time(now))) return null;
      const claimToken = randomUUID();
      const interruptedSend = Boolean(existing?.sendStartedAt);
      const row = existing ?? { attempts: 0, id: randomUUID(), lastError: '', nextAttemptAt: null, ...recipient };
      Object.assign(row, { claimedUntil: iso(leaseUntil), claimToken, sendStartedAt: null });
      state.digestDeliveries.set(key, row);
      return { attempts: row.attempts, claimToken, deliveryId: row.id, interruptedSend };
    },

    async beginChatDigestSend({ claimToken, deliveryId, dueBefore, leaseUntil, now, preparedAt = now, sendCounts, ...recipient }) {
      const delivery = owned(deliveryId, claimToken);
      if (!live(delivery, now)) return { ok: false, reason: 'fenced' };
      const items = itemsOf(recipient, preparedAt);
      const stop = (reason) => {
        Object.assign(delivery, { claimedUntil: null, claimToken: null });
        return { ok: false, reason };
      };
      const due = dueItems(items, dueBefore, preparedAt);
      if (!due.length) return stop('not-due');
      if (!stillCurrent(due, sendCounts)) return stop('changed');
      Object.assign(delivery, { claimedUntil: iso(leaseUntil), sendStartedAt: iso(now) });
      return { ok: true };
    },

    async completeChatDigestSend({ claimToken, deliveryId, now, preparedAt, released = [], sendCounts, ...recipient }) {
      // Marked even if this owner was fenced meanwhile: the email went out.
      for (const row of state.notifications) {
        if (recipientKey(row) !== recipientKey(recipient) || !isCandidate(row, now)) continue;
        const count = sendCounts.get(row.id);
        if (!count || count <= Number(row.summary.digestBaseCount ?? 0)) continue;
        Object.assign(row, { digestDeliveryId: deliveryId, digestError: '', digestSentAt: iso(now) });
        if (row.collapseCount === count) row.digestState = 'sent';
        else {
          row.summary.digestBaseCount = count;
          row.digestAfter = iso(nextBatchAfter(row, count, preparedAt));
        }
      }
      const delivery = owned(deliveryId, claimToken);
      if (live(delivery, now)) release(recipient, released);
      if (delivery) state.digestDeliveries.delete(recipientKey(delivery));
    },

    async failChatDigestAttempt({ claimToken, deliveryId, error, itemIds = [], maxAttempts, now, retryAt = null, ...recipient }) {
      const delivery = owned(deliveryId, claimToken);
      if (!live(delivery, now)) return { fenced: true };
      const attempts = delivery.attempts + 1;
      if (retryAt && attempts < maxAttempts) {
        Object.assign(delivery, { attempts, claimedUntil: null, claimToken: null, lastError: error, nextAttemptAt: iso(retryAt), sendStartedAt: null });
        return { attempts, terminal: false };
      }
      const ids = new Set(itemIds);
      for (const row of state.notifications) {
        if (recipientKey(row) === recipientKey(recipient) && ids.has(row.id) && row.digestState === 'pending') Object.assign(row, { digestError: error, digestState: 'failed' });
      }
      state.digestDeliveries.delete(recipientKey(delivery));
      return { attempts, terminal: true };
    },

    async releaseChatDigest({ claimToken, deliveryId, now, released = [], ...recipient }) {
      const delivery = owned(deliveryId, claimToken);
      if (!delivery) return { fenced: true };
      const fenced = !live(delivery, now);
      if (!fenced) release(recipient, released);
      state.digestDeliveries.delete(recipientKey(delivery));
      return { fenced };
    },

    async abortChatDigestSend({ claimToken, deliveryId }) {
      const delivery = owned(deliveryId, claimToken);
      if (delivery) Object.assign(delivery, { claimedUntil: null, claimToken: null, sendStartedAt: null });
    },

    async getChatDigest(recipient) {
      const row = state.digestDeliveries.get(recipientKey(recipient));
      return row ? clone(row) : null;
    },
  };
}

const DELIVERY_COLUMNS = `id, tenant_id AS tenantId, principal_type AS principalType, principal_id AS principalId, claim_token AS claimToken,
  claimed_until AS claimedUntil, send_started_at AS sendStartedAt, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError`;

async function withTransaction(pool, handler) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const result = await handler(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

export function createMysqlChatDigestMethods({ pool }) {
  const where = 'tenant_id = ? AND principal_type = ? AND principal_id = ?';
  const args = ({ principalId, principalType, tenantId }) => [tenantId, principalType, String(principalId)];
  const itemWhere = `${where} AND digest_state = 'pending' AND read_at IS NULL AND digest_after IS NOT NULL AND (kind = 'channel_post' OR digest_after <= ?)`;
  const fromRow = (rows) => rows.map(notificationFromRow);

  async function lockItems(connection, recipient, now) {
    const [rows] = await connection.execute(`SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE ${itemWhere} FOR UPDATE`, [...args(recipient), new Date(now)]);
    return fromRow(rows);
  }
  async function lockDelivery(connection, deliveryId) {
    const [rows] = await connection.execute(`SELECT ${DELIVERY_COLUMNS} FROM chat_digest_deliveries WHERE id = ? FOR UPDATE`, [deliveryId]);
    return rows[0] ?? null;
  }
  async function release(connection, recipient, released) {
    for (const entry of released) {
      await connection.execute(`UPDATE notifications SET digest_state = 'released', digest_error = ? WHERE ${where} AND id = ? AND digest_state = 'pending'`, [entry.reason, ...args(recipient), entry.id]);
    }
  }

  return {
    async listDueChatDigests({ dueBefore, limit = 50, now }) {
      const bounded = Math.max(1, Math.min(500, Number.parseInt(String(limit), 10) || 50));
      const [rows] = await pool.execute(
        `SELECT n.tenant_id AS tenantId, n.principal_type AS principalType, n.principal_id AS principalId, MAX(n.digest_after) AS lastJoinedAt
          FROM notifications n
          LEFT JOIN chat_digest_deliveries d ON d.tenant_id = n.tenant_id AND d.principal_type = n.principal_type AND d.principal_id = n.principal_id
          WHERE n.digest_state = 'pending' AND n.read_at IS NULL AND n.digest_after IS NOT NULL AND (n.kind = 'channel_post' OR n.digest_after <= ?)
            AND (d.id IS NULL OR ((d.claimed_until IS NULL OR d.claimed_until <= ?) AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)))
          GROUP BY n.tenant_id, n.principal_type, n.principal_id
          HAVING MAX(CASE WHEN n.kind <> 'channel_post' THEN n.digest_after END) < ?
              OR GREATEST(MIN(CASE WHEN n.kind = 'channel_post' THEN n.digest_after END),
                          MAX(CASE WHEN n.kind = 'channel_post' THEN n.updated_at END)) < ?
              OR MIN(CASE WHEN n.kind = 'channel_post' THEN n.digest_after END) <= ?
          ORDER BY lastJoinedAt
          LIMIT ${bounded}`,
        [new Date(now), new Date(now), new Date(now), new Date(dueBefore), new Date(dueBefore), new Date(time(now) - CHANNEL_WAIT_MS)],
      );
      return rows.map((row) => ({ ...row, lastJoinedAt: iso(row.lastJoinedAt) }));
    },

    async listChatDigestItems({ dueBefore, now, ...recipient }) {
      const [rows] = await pool.execute(`SELECT ${NOTIFICATION_COLUMNS} FROM notifications WHERE ${itemWhere} ORDER BY created_at, id`, [...args(recipient), new Date(now)]);
      return dueItems(fromRow(rows), dueBefore, now);
    },

    async claimChatDigest({ dueBefore, leaseUntil, now, ...recipient }) {
      return withTransaction(pool, async (connection) => {
        const items = await lockItems(connection, recipient, now);
        if (!items.length) {
          await connection.execute(`DELETE FROM chat_digest_deliveries WHERE ${where}`, args(recipient));
          return null;
        }
        if (!dueItems(items, dueBefore, now).length) return null;
        const [existingRows] = await connection.execute(`SELECT ${DELIVERY_COLUMNS} FROM chat_digest_deliveries WHERE ${where} FOR UPDATE`, args(recipient));
        const existing = existingRows[0] ?? null;
        if (existing && (time(existing.claimedUntil) > time(now) || time(existing.nextAttemptAt) > time(now))) return null;
        const claimToken = randomUUID();
        if (existing) {
          await connection.execute('UPDATE chat_digest_deliveries SET claim_token = ?, claimed_until = ?, send_started_at = NULL, updated_at = ? WHERE id = ?', [claimToken, new Date(leaseUntil), new Date(now), existing.id]);
          return { attempts: Number(existing.attempts ?? 0), claimToken, deliveryId: existing.id, interruptedSend: Boolean(existing.sendStartedAt) };
        }
        const deliveryId = randomUUID();
        try {
          await connection.execute(
            `INSERT INTO chat_digest_deliveries (id, tenant_id, principal_type, principal_id, claim_token, claimed_until, attempts, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
            [deliveryId, ...args(recipient), claimToken, new Date(leaseUntil), new Date(now), new Date(now)],
          );
        } catch (error) {
          if (error?.code === 'ER_DUP_ENTRY') return null;
          throw error;
        }
        return { attempts: 0, claimToken, deliveryId, interruptedSend: false };
      });
    },

    async beginChatDigestSend({ claimToken, deliveryId, dueBefore, leaseUntil, now, preparedAt = now, sendCounts, ...recipient }) {
      return withTransaction(pool, async (connection) => {
        const items = await lockItems(connection, recipient, preparedAt);
        const delivery = await lockDelivery(connection, deliveryId);
        if (!delivery || delivery.claimToken !== claimToken || !live(delivery, now)) return { ok: false, reason: 'fenced' };
        const stop = async (reason) => {
          await connection.execute('UPDATE chat_digest_deliveries SET claim_token = NULL, claimed_until = NULL, updated_at = ? WHERE id = ? AND claim_token = ?', [new Date(now), deliveryId, claimToken]);
          return { ok: false, reason };
        };
        const due = dueItems(items, dueBefore, preparedAt);
        if (!due.length) return stop('not-due');
        if (!stillCurrent(due, sendCounts)) return stop('changed');
        await connection.execute('UPDATE chat_digest_deliveries SET claimed_until = ?, send_started_at = ?, updated_at = ? WHERE id = ? AND claim_token = ?', [new Date(leaseUntil), new Date(now), new Date(now), deliveryId, claimToken]);
        return { ok: true };
      });
    },

    async completeChatDigestSend({ claimToken, deliveryId, now, preparedAt, released = [], sendCounts, ...recipient }) {
      await withTransaction(pool, async (connection) => {
        const sentIds = [];
        for (const row of await lockItems(connection, recipient, now)) {
          const count = sendCounts.get(row.id);
          if (!count || count <= Number(row.summary.digestBaseCount ?? 0)) continue;
          if (row.collapseCount === count) {
            sentIds.push(row.id);
            continue;
          }
          // A post arrived while SMTP was sending. Only acknowledge the posts in the email.
          await connection.execute(
            `UPDATE notifications SET summary_json = JSON_SET(summary_json, '$.digestBaseCount', CAST(? AS UNSIGNED)),
               digest_after = ?, digest_sent_at = ?, digest_delivery_id = ?, digest_error = ''
             WHERE ${where} AND id = ?`,
            [count, nextBatchAfter(row, count, preparedAt), new Date(now), deliveryId, ...args(recipient), row.id],
          );
        }
        if (sentIds.length) {
          // Marked even if this owner was fenced meanwhile: the email went out.
          await connection.execute(
            `UPDATE notifications SET digest_state = 'sent', digest_sent_at = ?, digest_delivery_id = ?, digest_error = ''
              WHERE ${where} AND digest_state = 'pending' AND id IN (${placeholders(sentIds)})`,
            [new Date(now), deliveryId, ...args(recipient), ...sentIds],
          );
        }
        const delivery = await lockDelivery(connection, deliveryId);
        if (!delivery || delivery.claimToken !== claimToken) return;
        if (live(delivery, now)) await release(connection, recipient, released);
        await connection.execute('DELETE FROM chat_digest_deliveries WHERE id = ? AND claim_token = ?', [deliveryId, claimToken]);
      });
    },

    async failChatDigestAttempt({ claimToken, deliveryId, error, itemIds = [], maxAttempts, now, retryAt = null, ...recipient }) {
      return withTransaction(pool, async (connection) => {
        await lockItems(connection, recipient, now);
        const delivery = await lockDelivery(connection, deliveryId);
        if (!delivery || delivery.claimToken !== claimToken || !live(delivery, now)) return { fenced: true };
        const attempts = Number(delivery.attempts ?? 0) + 1;
        if (retryAt && attempts < maxAttempts) {
          await connection.execute(
            `UPDATE chat_digest_deliveries SET attempts = ?, next_attempt_at = ?, last_error = ?, claim_token = NULL, claimed_until = NULL, send_started_at = NULL, updated_at = ?
              WHERE id = ? AND claim_token = ?`,
            [attempts, new Date(retryAt), error, new Date(now), deliveryId, claimToken],
          );
          return { attempts, terminal: false };
        }
        if (itemIds.length) {
          await connection.execute(`UPDATE notifications SET digest_state = 'failed', digest_error = ? WHERE ${where} AND digest_state = 'pending' AND id IN (${placeholders(itemIds)})`, [error, ...args(recipient), ...itemIds]);
        }
        await connection.execute('DELETE FROM chat_digest_deliveries WHERE id = ? AND claim_token = ?', [deliveryId, claimToken]);
        return { attempts, terminal: true };
      });
    },

    async releaseChatDigest({ claimToken, deliveryId, now, released = [], ...recipient }) {
      return withTransaction(pool, async (connection) => {
        await lockItems(connection, recipient, now);
        const delivery = await lockDelivery(connection, deliveryId);
        if (!delivery || delivery.claimToken !== claimToken) return { fenced: true };
        const fenced = !live(delivery, now);
        if (!fenced) await release(connection, recipient, released);
        await connection.execute('DELETE FROM chat_digest_deliveries WHERE id = ? AND claim_token = ?', [deliveryId, claimToken]);
        return { fenced };
      });
    },

    async abortChatDigestSend({ claimToken, deliveryId, now }) {
      await pool.execute('UPDATE chat_digest_deliveries SET claim_token = NULL, claimed_until = NULL, send_started_at = NULL, updated_at = ? WHERE id = ? AND claim_token = ?', [new Date(now), deliveryId, claimToken]);
    },

    async getChatDigest(recipient) {
      const [rows] = await pool.execute(`SELECT ${DELIVERY_COLUMNS} FROM chat_digest_deliveries WHERE ${where}`, args(recipient));
      return rows[0] ?? null;
    },
  };
}
