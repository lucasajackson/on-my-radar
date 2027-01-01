// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RadarDto, SessionWorkspaceDto } from '@onmyradar/contract';
import { ApiError, api } from '../lib/api';
import { registerUiExtensions, resetUiExtensionsForTesting } from '../extensions';
import { AppShell } from './shell';
import { QueryError } from './query-error';
import { WorkspaceBanner } from './workspace-banner';

const { session } = vi.hoisted(() => ({
  session: { workspace: null as SessionWorkspaceDto | null },
}));
vi.mock('../lib/session', async (original) => ({
  ...(await original<object>()),
  useSession: () => ({ user: { id: 'me', state: 'active', email: 'me@example.test' }, ...session }),
  useRadars: () => ({ data: { radars: [] as RadarDto[] }, isPending: false }),
  useTopics: () => ({ data: { topics: [] }, isPending: false }),
  useDropBox: () => ({ data: null }),
  useSignOut: () => vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  useRouter: () => ({ navigate: vi.fn() }),
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: '/', state: { __TSR_index: 0 } } }),
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock('../lib/use-push-binding', () => ({ usePushBinding: () => undefined }));
vi.mock('../lib/focus', () => ({ focusWhenPresent: () => undefined }));
vi.mock('../lib/navstack', () => ({
  useNavStack: () => ({ canPop: false, direction: 'none', nonce: 0 }),
  upFor: () => null,
}));
vi.mock('./notifications', () => ({ useNotificationCounts: () => ({ data: null }) }));
vi.mock('./universal-search', () => ({ UniversalSearch: () => null }));

const WORKSPACE: SessionWorkspaceDto = { id: 'ws-1', name: 'Example workspace', state: 'active' };
const mounted: HTMLElement[] = [];

async function draw(content: ReactNode): Promise<HTMLElement> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const node = document.createElement('div');
  document.body.append(node);
  mounted.push(node);
  await act(async () =>
    createRoot(node).render(
      <QueryClientProvider client={new QueryClient()}>{content}</QueryClientProvider>,
    ),
  );
  return node;
}

beforeEach(() => {
  session.workspace = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  for (const node of mounted.splice(0)) node.remove();
  resetUiExtensionsForTesting();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const elsewhere = new ApiError(403, 'other_workspace', 'That is in another workspace', {
  workspaceId: 'ws-2',
  workspaceName: 'Second workspace',
});

it('a link into another workspace offers to switch, or to stay', async () => {
  const choose = vi.spyOn(api.workspaces, 'choose').mockResolvedValue({ workspace: null });
  const assign = vi.fn();
  vi.stubGlobal('location', { pathname: '/radar/r1', search: '?q=1', assign });
  const node = await draw(<QueryError error={elsewhere} resource="Radar" retry={vi.fn()} />);
  expect(node.textContent).toContain('This radar is in Second workspace');
  expect(node.textContent).toContain("You're in Personal.");
  expect(node.textContent).toContain('Stay');
  expect(node.textContent).not.toContain('Try again');
  const button = [...node.querySelectorAll('button')].find((b) =>
    b.textContent.startsWith('Switch'),
  );
  await act(async () => button?.click());
  expect(choose).toHaveBeenCalledWith('ws-2');
  expect(assign).toHaveBeenCalledWith('/radar/r1?q=1');
  vi.unstubAllGlobals();
});

it('names the workspace they are in, when it is one', async () => {
  session.workspace = WORKSPACE;
  const node = await draw(<QueryError error={elsewhere} resource="Array" retry={vi.fn()} />);
  expect(node.textContent).toContain("You're in Example workspace.");
});

it('an extension draws the switch when it registers one', async () => {
  const choose = vi.spyOn(api.workspaces, 'choose');
  const node = vi.fn();
  registerUiExtensions([{ name: 'a-build', switchWorkspace: node }]);
  const shown = await draw(<QueryError error={elsewhere} resource="Radar" retry={vi.fn()} />);
  await act(async () => [...shown.querySelectorAll('button')][0]?.click());
  expect(node).toHaveBeenCalledWith('ws-2', expect.any(String));
  expect(choose).not.toHaveBeenCalled();
});

it('a refusal that is not about a workspace reads as it always did', async () => {
  const node = await draw(
    <QueryError
      error={new ApiError(404, 'not_found', 'Not found')}
      resource="Radar"
      retry={vi.fn()}
    />,
  );
  expect(node.textContent).toContain('Radar not found');
  expect(node.textContent).not.toContain('Switch to');
});

it('says a switched-off workspace is kept and readable, and only then', async () => {
  session.workspace = { ...WORKSPACE, state: 'read_only' };
  const node = await draw(<WorkspaceBanner />);
  expect(node.querySelector('[role="status"]')?.textContent).toBe(
    'Example workspace is switched off. Everything is kept, and you can still read it.',
  );
  session.workspace = WORKSPACE;
  expect((await draw(<WorkspaceBanner />)).textContent).toBe('');
  session.workspace = null;
  expect((await draw(<WorkspaceBanner />)).textContent).toBe('');
});

it('in a workspace the rail has no Dashboards, a way back to Personal, and its own empty sentence', async () => {
  session.workspace = WORKSPACE;
  const node = await draw(<AppShell>page</AppShell>);
  const text = node.textContent;
  expect(text).not.toContain('Dashboards');
  expect(text).toContain('Back to Personal');
  expect(text).toContain('Nothing here yet.');
  // The phone's bar names the workspace.
  expect(node.querySelector('.workspace-bar')?.textContent).toContain('Example workspace');
});

it('outside a workspace the rail is exactly what it was', async () => {
  const node = await draw(<AppShell>page</AppShell>);
  const text = node.textContent;
  expect(text).toContain('Dashboards');
  expect(text).toContain('No radars yet. Create one to start dropping blips.');
  expect(text).not.toContain('Personal');
  expect(node.querySelector('.workspace-bar')).toBeNull();
});
