// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { CHARTER_DRAFTS, forgetDrafts, readDraft, writeDraft } from './drafts';
import { queryKeys, SessionProvider, useDropBox } from './session';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => window.sessionStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

async function session(user: { id: string } | null, client: QueryClient) {
  vi.spyOn(api.auth, 'session').mockResolvedValue({ user } as never);
  await act(async () => client.invalidateQueries({ queryKey: queryKeys.session }));
  await settle();
}

it('forgets every draft of the person who was signed in when the account changes or ends', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(api.auth, 'session').mockResolvedValue({ user: { id: 'alice' } } as never);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SessionProvider>
          <p>app</p>
        </SessionProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  writeDraft('charter-draft:alice:r', '{"markdown":"private"}');
  writeDraft('charter-mine:alice:r', '{"markdown":"private"}');
  writeDraft('quick-drop', 'alice was typing this');
  writeDraft('radar:r', 'and this');
  // Another account signs in in this tab.
  await session({ id: 'bob' }, client);
  expect(readDraft('charter-draft:alice:r')).toBe('');
  expect(readDraft('charter-mine:alice:r')).toBe('');
  expect(readDraft('quick-drop')).toBe('');
  expect(readDraft('radar:r')).toBe('');
  expect(window.sessionStorage.length).toBe(0);
  // And signing out takes bob's.
  writeDraft('charter-mine:bob:r', '{"markdown":"bobs"}');
  writeDraft('quick-drop', 'bob was typing this');
  await session(null, client);
  expect(readDraft('charter-mine:bob:r')).toBe('');
  expect(readDraft('quick-drop')).toBe('');
  await act(async () => root.unmount());
});

it('drops everything cached for the person who was signed in when another account takes over', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(api.auth, 'session').mockResolvedValue({ user: { id: 'alice' } } as never);
  const dropBox = vi.spyOn(api.radars, 'dropBox').mockResolvedValue({
    radar: { id: 'alice-drop-box' },
  } as never);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const Probe = () => {
    const box = useDropBox();
    return <p data-testid="box">{box.data?.radar.id ?? 'none'}</p>;
  };
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SessionProvider>
          <Probe />
        </SessionProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  expect(host.textContent).toBe('alice-drop-box');
  client.setQueryData(['radars'], [{ id: 'alices-radar' }]);

  dropBox.mockResolvedValue({ radar: { id: 'bob-drop-box' } } as never);
  await session({ id: 'bob' }, client);
  // The drop box never goes stale on its own; it is asked for again as bob's, however long a busy runner takes.
  await act(async () => vi.waitFor(() => expect(host.textContent).toBe('bob-drop-box')));
  expect(client.getQueryData(['radars'])).toBeUndefined();
  expect(client.getQueryData(queryKeys.session)).toEqual({ user: { id: 'bob' } });
  await act(async () => root.unmount());
});

it('keeps the cache when the same person is still signed in', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(api.auth, 'session').mockResolvedValue({ user: { id: 'alice' } } as never);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SessionProvider>
          <p>app</p>
        </SessionProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
  client.setQueryData(['radars'], [{ id: 'alices-radar' }]);
  await session({ id: 'alice' }, client);
  expect(client.getQueryData(['radars'])).toEqual([{ id: 'alices-radar' }]);
  await act(async () => root.unmount());
});

it('forgetDrafts takes the session copy and the in-memory one, and only what starts with the prefix', () => {
  writeDraft('charter-draft:u:r', 'x');
  writeDraft('other', 'y');
  forgetDrafts(CHARTER_DRAFTS);
  expect(readDraft('charter-draft:u:r')).toBe('');
  expect(window.sessionStorage.getItem('omr:draft:charter-draft:u:r')).toBeNull();
  expect(readDraft('other')).toBe('y');
});
