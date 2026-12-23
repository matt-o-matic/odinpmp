import assert from 'node:assert/strict';
import test from 'node:test';

import { describeConsentDestination } from '../src/lib/integrations/mcp-consent.js';

test('a loopback callback names the client only as the name it gives and says Odin cannot verify it', () => {
  for (const redirectUri of ['http://127.0.0.1:43117/api/odin/oauth/callback', 'http://localhost:5310/api/odin/oauth/callback', 'http://[::1]:61000/api/odin/oauth/callback']) {
    const value = describeConsentDestination({ name: 'Njovu', redirectUri });
    assert.equal(value.local, true, redirectUri);
    assert.equal(value.destination, `Return to an application on this computer that calls itself Njovu (${new URL(redirectUri).origin})`);
    assert.equal(value.warning, 'Odin cannot verify which application on this computer this is. Connect only if you started this connection from Njovu yourself.');
  }
});

test('an HTTPS callback shows its exact host and no loopback warning', () => {
  assert.deepEqual(describeConsentDestination({ name: 'Njovu', redirectUri: 'https://njovu.example.ts.net/api/odin/oauth/callback' }),
    { local: false, destination: 'Return to njovu.example.ts.net', warning: '' });
  assert.equal(describeConsentDestination({ name: 'Njovu', redirectUri: 'https://njovu.example.test:8443/api/odin/oauth/callback' }).destination, 'Return to njovu.example.test:8443');
});
