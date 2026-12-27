// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { UserDto } from '@onmyradar/contract';
import { api } from './lib/api';
import { SessionProvider } from './lib/session';
import { registerUiExtensions, resetUiExtensionsForTesting } from './extensions';

// The frame itself is not what these tests are about: a marker round the page says it is there.
vi.mock('./components/shell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div data-frame="core">{children}</div>,
  labelForPath: () => '',
}));

// jsdom does not implement scrolling; the router asks for it on navigation.
Object.assign(window, { scrollTo: () => undefined });

let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
});
afterEach(() => {
  host.remove();
  vi.restoreAllMocks();
});

async function openAt(path: string, user: Partial<UserDto> | null) {
  vi.spyOn(api.auth, 'session').mockResolvedValue({ user } as never);
  const { router } = await import('./router');
  router.history.push(path);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionProvider>
          <RouterProvider router={router} />
        </SessionProvider>
      </QueryClientProvider>,
    ),
  );
  for (let i = 0; i < 40 && /One moment/.test(host.textContent); i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  return root;
}

it('shows the not-found page, not a blank shell, for an address that is no route', async () => {
  const root = await openAt('/docs/never/was/a/page', null);
  expect(host.textContent).toContain('Nothing here');
  expect(host.textContent).toContain('Go home');
  // Nobody is signed in: there is no frame to put it in.
  expect(host.querySelector('[data-frame]')).toBeNull();
  await act(async () => root.unmount());
});

it('puts the not-found page inside the frame for a signed-in person', async () => {
  const root = await openAt('/docs/never/was/a/page', {
    id: 'u1',
    state: 'active',
    email: 'a@example.com',
  });
  const frame = host.querySelector('[data-frame]');
  expect(frame?.textContent).toContain('Nothing here');
  await act(async () => root.unmount());
});

it('draws the extension’s not-found page, inside the frame', async () => {
  resetUiExtensionsForTesting();
  // The router is already built by now; what an extension registers for this is read when it renders.
  registerUiExtensions([{ name: 'host', notFound: () => <p>Custom nothing here</p> }]);
  try {
    const root = await openAt('/never/was', { id: 'u1', state: 'active', email: 'a@example.com' });
    expect(host.querySelector('[data-frame]')?.textContent).toContain('Custom nothing here');
    expect(host.textContent).not.toContain('Go home');
    await act(async () => root.unmount());
  } finally {
    resetUiExtensionsForTesting();
  }
});
