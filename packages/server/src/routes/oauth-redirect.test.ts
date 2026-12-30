/**
 * Which redirect addresses an OAuth client may register: https, or http on loopback.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLIENT_REGISTRATIONS_PER_NETWORK_PER_HOUR } from '../auth/codes.js';
import { loadEnv, setEnvForTesting } from '../env.js';
import { createApp } from '../app.js';

const register = (redirect: string, headers: Record<string, string> = {}) =>
  createApp().request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [redirect] }),
  });

describe('OAuth redirect addresses', () => {
  beforeEach(() =>
    setEnvForTesting(
      loadEnv({
        DATABASE_URL: process.env['DATABASE_URL'] ?? 'postgresql://not-connected/test',
        SESSION_SECRET: 'test-only-secret-with-at-least-32-characters',
        MCP_ALLOWED_REDIRECT_HOSTS: 'claude.ai',
      }),
    ),
  );
  afterEach(() => setEnvForTesting(null));

  it('refuses every scheme but http(s) on loopback, and plain http elsewhere', async () => {
    for (const redirect of [
      'custom-app://localhost/callback',
      'vscode://localhost/callback',
      'ftp://127.0.0.1/callback',
      'file://localhost/etc/hosts',
      'http://claude.ai/callback',
    ]) {
      const res = await register(redirect);
      expect(res.status, redirect).toBe(400);
      expect(await res.text(), redirect).toMatch(/https, or http on loopback/);
    }
  });

  it.skipIf(!process.env['DATABASE_URL'])(
    'registers https on an allowed host and http on loopback',
    async () => {
      const { runMigrations } = await import('../db/migrate.js');
      const { closeDb } = await import('../db/client.js');
      await runMigrations();
      try {
        for (const redirect of [
          'https://claude.ai/api/mcp/auth_callback',
          'http://127.0.0.1:33418/callback',
          'http://localhost:6274/oauth/callback',
          'http://[::1]:8080/cb',
        ]) {
          expect((await register(redirect)).status, redirect).toBe(201);
        }
      } finally {
        await closeDb();
      }
    },
    30_000,
  );

  it.skipIf(!process.env['DATABASE_URL'])(
    'registers a capped number of clients per network in an hour',
    async () => {
      const { runMigrations } = await import('../db/migrate.js');
      const { closeDb } = await import('../db/client.js');
      await runMigrations();
      const octet = () => Math.floor(Math.random() * 250);
      const from = { 'cf-connecting-ip': `198.51.${octet()}.${octet()}` };
      const redirect = 'https://claude.ai/api/mcp/auth_callback';
      try {
        for (let i = 0; i < CLIENT_REGISTRATIONS_PER_NETWORK_PER_HOUR; i++) {
          expect((await register(redirect, from)).status).toBe(201);
        }
        const refused = await register(redirect, from);
        expect(refused.status).toBe(429);
        expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
        const elsewhere = { 'cf-connecting-ip': `203.0.${octet()}.${octet()}` };
        expect((await register(redirect, elsewhere)).status).toBe(201);
      } finally {
        await closeDb();
      }
    },
    60_000,
  );
});
