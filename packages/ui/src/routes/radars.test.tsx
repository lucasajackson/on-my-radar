// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { RadarDto, SessionWorkspaceDto } from '@onmyradar/contract';
import { registerUiExtensions, resetUiExtensionsForTesting } from '../extensions';
import { RadarsRoute } from './radars';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
}));
const session = vi.hoisted(() => ({ workspace: null as SessionWorkspaceDto | null }));
const dropBox = {
  id: 'd1',
  name: 'Drop box',
  isDropBox: true,
  kind: 'standard',
  template: 'stream',
  visibility: 'private',
  access: { role: 'owner', canManage: true, canWrite: true },
} as unknown as RadarDto;
const work = {
  ...dropBox,
  id: 'r1',
  name: 'Shared work',
  isDropBox: false,
  workspace: { id: 'w1', name: 'Example Co' },
} as unknown as RadarDto;
vi.mock('../lib/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSession: () => ({ user: { state: 'active' }, workspace: session.workspace }),
  useListedWorkspace: () => session.workspace,
  useRadars: () => ({ data: { radars: [dropBox, work] }, isLoading: false }),
  useDropBox: () => ({ data: { radar: dropBox } }),
  useTopics: () => ({ data: { topics: [] } }),
}));
vi.mock('../components/notifications', () => ({
  useNotificationCounts: () => ({ data: { total: 0, byRadar: {} } }),
}));

afterEach(() => {
  document.body.innerHTML = '';
});

const render = async (workspace: SessionWorkspaceDto | null) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  session.workspace = workspace;
  const host = document.createElement('div');
  document.body.append(host);
  await act(async () =>
    createRoot(host).render(
      <QueryClientProvider client={new QueryClient()}>
        <RadarsRoute />
      </QueryClientProvider>,
    ),
  );
  return host.textContent;
};

it('offers the drop box, and your own beside the workspace', async () => {
  expect(await render(null)).toContain('Unsorted blips');
  const text = await render({ id: 'w1', name: 'Example Co', state: 'active' });
  for (const part of ['Unsorted blips', 'Yours', 'No radars yet.', 'Example Co', 'Shared work'])
    expect(text).toContain(part);
});

it('has an Activity row, except while a host’s frame shows what people are told', async () => {
  let shown = false;
  resetUiExtensionsForTesting();
  registerUiExtensions([{ name: 'host', showsActivity: () => shown }]);
  try {
    expect(await render(null)).toContain('Activity');
    shown = true;
    expect(await render(null)).not.toContain('Activity');
  } finally {
    resetUiExtensionsForTesting();
  }
});
