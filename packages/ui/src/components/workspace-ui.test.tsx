// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RadarDto, SessionWorkspaceDto, TopicDto } from '@onmyradar/contract';
import { ApiError, api } from '../lib/api';
import { registerUiExtensions, resetUiExtensionsForTesting } from '../extensions';
import { must } from '../lib/must';
import { AppShell } from './shell';
import { QueryError } from './query-error';
import { PlaceField } from './place-field';

const { session } = vi.hoisted(() => ({
  session: {
    workspace: null as SessionWorkspaceDto | null,
    radars: [] as RadarDto[],
    topics: [] as TopicDto[],
  },
}));
vi.mock('../lib/session', async (original) => ({
  ...(await original<object>()),
  useSession: () => ({
    user: { id: 'me', state: 'active', email: 'me@example.test' },
    workspace: session.workspace,
  }),
  useListedWorkspace: () => (session.workspace?.state === 'active' ? session.workspace : null),
  useRadars: () => ({ data: { radars: session.radars }, isPending: false }),
  useTopics: () => ({ data: { topics: session.topics }, isPending: false }),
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
  Object.assign(session, { workspace: null, radars: [], topics: [] });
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
  expect(node.textContent).not.toContain("You're in");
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

it('a switch that fails says so in place and goes nowhere', async () => {
  const assign = vi.fn();
  vi.stubGlobal('location', { pathname: '/radar/r1', search: '', assign });
  const choose = vi.spyOn(api.workspaces, 'choose');
  const node = await draw(<QueryError error={elsewhere} resource="Radar" retry={vi.fn()} />);
  const press = () => act(async () => must(node.querySelector('button')).click());
  choose.mockRejectedValueOnce(new ApiError(503, 'unavailable', 'Switching is unavailable.'));
  await press();
  expect(node.textContent).toContain('Switching is unavailable.');
  choose.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await press();
  expect(node.textContent).toContain('That did not work. Try again in a moment.');
  expect(assign).not.toHaveBeenCalled();
  // And it can be tried again.
  choose.mockResolvedValueOnce({ workspace: null });
  await press();
  expect(assign).toHaveBeenCalledWith('/radar/r1');
});

it('a switch this person cannot make is said, not offered', async () => {
  const switchRefusal = vi.fn().mockResolvedValue('You cannot switch there.');
  registerUiExtensions([{ name: 'a-build', switchWorkspace: vi.fn(), switchRefusal }]);
  const node = await draw(<QueryError error={elsewhere} resource="Radar" retry={vi.fn()} />);
  await act(async () => vi.waitFor(() => expect(node.textContent).toContain('You cannot switch')));
  expect(switchRefusal).toHaveBeenCalledWith('ws-2');
  expect(node.textContent).toContain('This radar is in Second workspace');
  expect(node.querySelector('button')).toBeNull();
});

it('when it cannot be told whether they can switch, that is logged and the button is drawn', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const broken = new Error('broken');
  registerUiExtensions([
    { name: 'a-build', switchWorkspace: vi.fn(), switchRefusal: () => Promise.reject(broken) },
  ]);
  const node = await draw(<QueryError error={elsewhere} resource="Radar" retry={vi.fn()} />);
  await act(async () => vi.waitFor(() => expect(node.querySelector('button')).not.toBeNull()));
  expect(log).toHaveBeenCalledWith(expect.any(String), broken);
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

const radar = (name: string, more: Partial<RadarDto> = {}) =>
  ({
    id: name,
    name,
    kind: 'standard',
    blipCount: 1,
    accent: 'sky',
    glyph: 'radar',
    ...more,
  }) as RadarDto;
const there = { workspace: { id: WORKSPACE.id, name: WORKSPACE.name } };
/** The rail's text, cut at each place's name. */
const rail = (node: HTMLElement) => must(node.querySelector('.sidebar-nav'));
const press = async (node: HTMLElement, label: string) =>
  act(async () => must(node.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)).click());

it('in a workspace the rail has your own and then the workspace, each under its name', async () => {
  session.workspace = WORKSPACE;
  session.radars = [radar('Shared work', there), radar('My notes')];
  const node = await draw(<AppShell>page</AppShell>);
  const text = rail(node).textContent;
  expect(text).toContain('Dashboards');
  expect([...node.querySelectorAll('.sidebar-place')].map((h) => h.textContent)).toEqual([
    'Yours',
    'Example workspace',
  ]);
  const order = ['Yours', 'My notes', 'Example workspace', 'Shared work'].map((t) =>
    text.indexOf(t),
  );
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(order).not.toContain(-1);
});

it('an empty workspace says who will see what is started there', async () => {
  session.workspace = WORKSPACE;
  session.radars = [radar('My notes')];
  expect(rail(await draw(<AppShell>page</AppShell>)).textContent).toContain(
    'Nothing here yet. Everyone in Example workspace will see what you start.',
  );
});

it('a new radar starts in the list it was opened from, and says so', async () => {
  session.workspace = WORKSPACE;
  const node = await draw(<AppShell>page</AppShell>);
  await press(node, 'New radar in Example workspace');
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('Everyone in Example workspace will see it.'),
  );
  await press(document.body, 'New array in Yours');
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('Only you see it, until you share it.'),
  );
});

it.each([
  ['no workspace', null],
  ['a switched-off one', { ...WORKSPACE, state: 'read_only' as const }],
])('with %s the rail is one unnamed list and a form asks nothing', async (_name, workspace) => {
  session.workspace = workspace;
  const node = await draw(<AppShell>page</AppShell>);
  const text = node.textContent;
  expect(text).toContain('Dashboards');
  expect(text).toContain('No radars yet. Create one to start dropping blips.');
  expect(node.querySelector('.sidebar-place')).toBeNull();
  expect(node.querySelector('[aria-label="New radar"]')).not.toBeNull();
  expect(text).not.toContain('Example workspace');
  expect(text).not.toContain('Yours');
  expect((await draw(<PlaceField value={null} onChange={vi.fn()} />)).textContent).toBe('');
});
