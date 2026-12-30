/**
 * The session secret in `.env.example` is published, so a production instance refuses to start
 * with it; any other secret of the right length, and the example outside production, still load.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXAMPLE_SESSION_SECRET, loadEnv } from './env.js';

const base = { DATABASE_URL: 'postgresql://unused/test' };

describe('SESSION_SECRET', () => {
  it('names the same placeholder as .env.example', () => {
    const example = readFileSync(new URL('../../../.env.example', import.meta.url), 'utf8');
    expect(example).toContain(`SESSION_SECRET=${EXAMPLE_SESSION_SECRET}\n`);
  });

  it('refuses the example value in production', () => {
    expect(() =>
      loadEnv({ ...base, NODE_ENV: 'production', SESSION_SECRET: EXAMPLE_SESSION_SECRET }),
    ).toThrow(/published example value/);
  });

  it('accepts a secret of its own in production, and the example in development', () => {
    const own = 'a'.repeat(64);
    expect(loadEnv({ ...base, NODE_ENV: 'production', SESSION_SECRET: own }).SESSION_SECRET).toBe(
      own,
    );
    const dev = loadEnv({
      ...base,
      NODE_ENV: 'development',
      SESSION_SECRET: EXAMPLE_SESSION_SECRET,
    });
    expect(dev.SESSION_SECRET).toBe(EXAMPLE_SESSION_SECRET);
  });
});
