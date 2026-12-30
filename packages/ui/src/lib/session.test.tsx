// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { registerUiExtensions, resetUiExtensionsForTesting } from '../extensions';
import { ApiError, api } from './api';
import { SessionProvider, useSession } from './session';
import { must } from './must';

it('exposes a failed session read separately from a successful signed-out response and recovers on retry', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const failure = new ApiError(503, 'unavailable', 'Unavailable');
  const session = vi
    .spyOn(api.auth, 'session')
    .mockRejectedValueOnce(failure)
    .mockResolvedValue({ user: null });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let result: ReturnType<typeof useSession> | undefined;
  function Probe() {
    result = useSession();
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <SessionProvider>
            <Probe />
          </SessionProvider>
        </QueryClientProvider>,
      ),
    );
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result?.error).toBe(failure);
    });
    expect(result?.user).toBeNull();
    await act(async () => must(result).refresh());
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(result?.error).toBeNull();
    });
    expect(result?.user).toBeNull();
    expect(result?.loading).toBe(false);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
    session.mockRestore();
  }
});

const signedIn = (theme: 'system' | 'light' | 'dark') =>
  ({ user: { id: 'u1', email: 'u1@example.test', theme } }) as unknown as Awaited<
    ReturnType<typeof api.auth.session>
  >;
const mount = async (theme: 'system' | 'light' | 'dark') => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.spyOn(api.auth, 'session').mockResolvedValue(signedIn(theme));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SessionProvider>{null}</SessionProvider>
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(client.getQueryData(['session'])).toBeTruthy());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => root.unmount());
  host.remove();
};

it("applies the account's Light or Dark in any browser, and its System only where the browser has not chosen", async () => {
  const html = document.documentElement;
  try {
    // A browser that chose Light keeps it while the account says System.
    localStorage.setItem('omr.theme', 'light');
    html.setAttribute('data-theme', 'light');
    await mount('system');
    expect(html.getAttribute('data-theme')).toBe('light');
    // The account's Dark applies there all the same.
    await mount('dark');
    expect(html.getAttribute('data-theme')).toBe('dark');
    // A browser with no choice of its own follows the account's System.
    localStorage.removeItem('omr.theme');
    await mount('system');
    expect(html.hasAttribute('data-theme')).toBe(false);
  } finally {
    localStorage.removeItem('omr.theme');
    html.removeAttribute('data-theme');
    vi.restoreAllMocks();
  }
});

it("leaves the colour scheme alone when the host owns it, whatever the account's setting", async () => {
  const html = document.documentElement;
  resetUiExtensionsForTesting();
  registerUiExtensions([{ name: 'host', ownsTheme: true }]);
  try {
    html.setAttribute('data-theme', 'light');
    await mount('dark');
    expect(html.getAttribute('data-theme')).toBe('light');
    await mount('system');
    expect(html.getAttribute('data-theme')).toBe('light');
  } finally {
    resetUiExtensionsForTesting();
    html.removeAttribute('data-theme');
    vi.restoreAllMocks();
  }
});
