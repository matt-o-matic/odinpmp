import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parse } from 'dotenv';
import mysql from 'mysql2/promise';

import { loadEnv } from '../src/config/env.js';
import { createApplicationObjectStorage } from '../src/lib/files/file-storage.js';

const read = (file) => readFileSync(new URL(`../../docs/cloud/${file}`, import.meta.url), 'utf8');
const proxy = read('Caddyfile');
const service = read('odin.service');
const cron = read('odin.cron');

for (const cloud of ['aws', 'azure']) {
  test(`${cloud} guide configures the production server, MySQL TLS and storage`, async () => {
    const guide = read(`${cloud}.md`);
    const example = guide.match(/^```dotenv\r?\n([\s\S]*?)^```/m)?.[1];
    assert.ok(example, 'Missing backend.env example');
    const settings = parse(example.replace(/<([a-z-]+)>/g, (_, name) => name.padEnd(40, 'x')));
    const env = loadEnv(settings);
    assert.equal(env.nodeEnv, 'production');
    assert.equal(env.seedDemoUser, false);
    assert.equal(env.frontendAppUrl, `${env.backendPublicUrl}/app`);
    assert.ok(proxy.startsWith(`${new URL(env.backendPublicUrl).host} {`));
    assert.ok(proxy.includes(`reverse_proxy 127.0.0.1:${env.port}`));
    assert.ok(env.recaptchaSiteKey && env.recaptchaSecretKey && env.smtpHost);
    assert.ok(env.clamavSocketPath);

    // Creating a pool parses the connection URL without opening a connection.
    const pool = mysql.createPool(env.databaseUrl);
    try {
      const db = pool.pool.config.connectionConfig;
      assert.equal(db.database, 'odin');
      assert.equal(db.ssl.rejectUnauthorized, true);
      assert.equal(db.ssl.verifyIdentity, true);
    } finally {
      await pool.end();
    }

    const storage = createApplicationObjectStorage(env, { namespace: 'vault' });
    assert.equal(storage.kind, 's3');
    assert.equal(storage.prefix, 'odin/vault');
    if (cloud === 'azure') {
      assert.equal(new URL(env.objectStorageEndpoint).protocol, 'https:');
      assert.equal(env.objectStorageForcePathStyle, true);
      assert.ok(settings.AWS_ACCESS_KEY_ID && settings.AWS_SECRET_ACCESS_KEY);
    } else {
      assert.equal(env.objectStorageEndpoint, '');
      assert.ok(!settings.AWS_ACCESS_KEY_ID && !settings.AWS_SECRET_ACCESS_KEY);
      const [policy, cors] = [...guide.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)].map((match) => JSON.parse(match[1]));
      assert.ok(policy.Statement.some(({ Action, Resource }) =>
        Resource === `arn:aws:s3:::${storage.bucket}` && Action.includes('s3:GetBucketVersioning')));
      assert.ok(cors.some((rule) => rule.AllowedOrigins.includes(env.backendPublicUrl)
        && ['GET', 'PUT'].every((method) => rule.AllowedMethods.includes(method))));
    }
  });
}

test('the cloud service and all three scheduled jobs load the same settings and CA bundle', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const setting of ['DOTENV_CONFIG_PATH=/etc/odin/backend.env', 'NODE_EXTRA_CA_CERTS=/etc/odin/mysql-ca.pem']) {
    assert.ok(service.includes(`Environment=${setting}`));
    assert.ok(cron.split(/\r?\n/).includes(setting));
  }
  const jobs = [...cron.matchAll(/^(.+?) odin cd (\S+) && npm run (job:[\w-]+)/gm)];
  assert.deepEqual(jobs.map(([, schedule, , name]) => [schedule, name]), [
    ['* * * * *', 'job:mail-queue'],
    ['*/15 * * * *', 'job:requirements-reminders'],
    ['0 * * * *', 'job:clean-sessions'],
  ]);
  for (const [, , directory, job] of jobs) {
    assert.ok(service.includes(`WorkingDirectory=${directory}`));
    assert.ok(scripts[job], job);
  }
});
