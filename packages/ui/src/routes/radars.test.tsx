// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { RadarDto, SessionWorkspaceDto } from '@onmyradar/contract';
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
vi.mock('../lib/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useSession: () => ({ user: { state: 'active' }, workspace: session.workspace }),
  useRadars: () => ({ data: { radars: [dropBox] }, isLoading: false }),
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

it('offers the drop box in Personal but not in an account workspace, where it stays in Personal', async () => {
  expect(await render(null)).toContain('Unsorted blips');
  expect(await render({ id: 'w1', name: 'Example Co', state: 'active' })).not.toContain(
    'Unsorted blips',
  );
});
