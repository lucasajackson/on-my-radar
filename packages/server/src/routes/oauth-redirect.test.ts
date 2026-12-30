/**
 * Which redirect addresses an OAuth client may register: https, or http on loopback.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv, setEnvForTesting } from '../env.js';
import { createApp } from '../app.js';

const register = (redirect: string) =>
  createApp().request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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
});
