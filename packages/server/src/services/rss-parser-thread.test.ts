/**
 * The feed thread failing in ways the real parser does not: it dies, or it
 * errors, without ever posting a result. The Worker is a stand-in here so the
 * failure is the test's choice; rss-parser.test.ts runs the real one.
 */
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const threads = vi.hoisted(() => ({
  behaviour: 'exit',
  terminated: 0,
}));

vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => {
        if (threads.behaviour === 'exit') this.emit('exit', 1);
        if (threads.behaviour === 'error')
          this.emit('error', new Error('ERR_WORKER_OUT_OF_MEMORY'));
      });
    }
    terminate() {
      threads.terminated += 1;
      return Promise.resolve(0);
    }
  },
}));

const { parseFeedWithin } = await import('./rss-parser.js');
const xml = '<rss><channel><item><guid>a</guid></item></channel></rss>';

beforeEach(() => {
  threads.terminated = 0;
});

describe('a feed thread that fails', () => {
  it('is a failed read when the thread exits without an answer', async () => {
    threads.behaviour = 'exit';
    await expect(parseFeedWithin(xml, 'https://x.test')).rejects.toThrow('Feed could not be read');
    expect(threads.terminated).toBe(1);
  });

  it('is a failed read when the thread errors, as it does past its memory limit', async () => {
    threads.behaviour = 'error';
    await expect(parseFeedWithin(xml, 'https://x.test')).rejects.toThrow('Feed could not be read');
    expect(threads.terminated).toBe(1);
  });

  it('is stopped at the deadline when the thread never answers', async () => {
    threads.behaviour = 'silent';
    await expect(parseFeedWithin(xml, 'https://x.test', 50)).rejects.toThrow(
      'Feed took too long to read',
    );
    expect(threads.terminated).toBe(1);
  });
});
