// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, api } from './api';
import { readDraft, writeDraft } from './drafts';
import { queryKeys, useSignOut } from './session';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

afterEach(() => {
  vi.restoreAllMocks();
  navigate.mockReset();
});

async function signOutWith(logout: () => Promise<{ ok: true; continue?: string }>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.spyOn(api.auth, 'logout').mockImplementation(logout);
  const client = new QueryClient();
  client.setQueryData(queryKeys.session, { user: { id: 'u1', state: 'pending' } });
  let signOut: () => Promise<void> = async () => undefined;
  function Probe() {
    signOut = useSignOut();
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await act(async () => signOut());
  await act(async () => root.unmount());
  return client;
}

it('forgets the cached user before going to /login, so login cannot bounce back', async () => {
  const client = await signOutWith(async () => ({ ok: true }));
  expect(client.getQueryData(queryKeys.session)).toBeUndefined();
  expect(navigate).toHaveBeenCalledWith({ to: '/login' });
});

it('forgets every unsent draft in the tab, capture and charter alike', async () => {
  writeDraft('quick-drop', 'typed before signing out');
  writeDraft('radar:r1', 'half a thought');
  writeDraft('charter-draft:u1:r1', '{"markdown":"x"}');
  await signOutWith(async () => ({ ok: true }));
  expect(readDraft('quick-drop')).toBe('');
  expect(readDraft('radar:r1')).toBe('');
  expect(readDraft('charter-draft:u1:r1')).toBe('');
});

it('stays put, still signed in, when the server did not end the session', async () => {
  const client = await signOutWith(() =>
    Promise.reject(new ApiError(503, 'unavailable', 'Unavailable')),
  );
  expect(client.getQueryData(queryKeys.session)).toBeDefined();
  expect(navigate).not.toHaveBeenCalled();
});

it('posts on to the sign-in method when the server says this session signs out there too', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
  const client = await signOutWith(async () => ({ ok: true, continue: '/api/auth/roving/logout' }));
  expect(client.getQueryData(queryKeys.session)).toBeUndefined();
  expect(submit).toHaveBeenCalledTimes(1);
  const form = submit.mock.contexts[0] as HTMLFormElement;
  expect(form.method).toBe('post');
  expect(new URL(form.action).pathname).toBe('/api/auth/roving/logout');
  expect(navigate).not.toHaveBeenCalled();
});

it('ignores a continuation that is not one of its own sign-in paths', async () => {
  const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
  await signOutWith(async () => ({ ok: true, continue: 'https://evil.example/logout' }));
  expect(submit).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledWith({ to: '/login' });
});
