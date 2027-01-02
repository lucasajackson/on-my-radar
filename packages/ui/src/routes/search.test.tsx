// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import {
  parseSearchQuery,
  type RadarDto,
  type SearchResultDto,
  type TopicDto,
} from '@onmyradar/contract';
import { SearchRoute } from './search';

const at = vi.hoisted((): { search: { q?: string; radarId?: string } } => ({ search: {} }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
  useSearch: () => at.search,
}));
const radar = {
  id: 'r1',
  name: 'Team radar',
  accent: 'blue',
  glyph: 'radar',
} as unknown as RadarDto;
const topic = { id: 't1', name: 'Team work', accent: 'blue', radarCount: 1 } as unknown as TopicDto;
vi.mock('../lib/session', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRadars: () => ({ data: { radars: [radar] } }),
  useTopics: () => ({ data: { topics: [topic] } }),
}));
vi.mock('../lib/api', () => ({
  api: {
    search: {
      suggest: () => Promise.resolve({}),
      run: (q: string) => {
        const { text, tokens, problems } = parseSearchQuery(q);
        return Promise.resolve({
          items: [],
          nextCursor: null,
          text,
          total: 0,
          filters: tokens.map(({ field, raw }) => ({ field, raw, resolved: true, label: raw })),
          problems,
          unresolved: false,
          ranking: 'relevance',
        } as unknown as SearchResultDto);
      },
    },
  },
}));
afterEach(() => {
  document.body.innerHTML = '';
});

const shown = async (search: typeof at.search) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  at.search = search;
  const host = document.body.appendChild(document.createElement('div'));
  await act(async () =>
    createRoot(host).render(
      <QueryClientProvider client={new QueryClient()}>
        <SearchRoute />
      </QueryClientProvider>,
    ),
  );
  await act(async () => vi.waitFor(() => expect(host.textContent).toContain('best match')));
  return host.textContent;
};

it('lists the radars and arrays the words name, and counts them', async () => {
  const page = await shown({ q: 'team' });
  expect(page).toContain('Team radar');
  expect(page).toContain('Team work');
  expect(page).toContain('2 matches');
  expect(page).toContain('No matching blips.');
  expect(page).not.toContain('Nothing matches');
});

it('lists none of them in a search held to one radar', async () => {
  const page = await shown({ q: 'team', radarId: 'r1' });
  expect(page).not.toContain('Team work');
  expect(page).toContain('Nothing matches');
});

it.each(['team tag:work', 'team from:ada', 'team is:blue'])(
  'lists and counts none of them for %s: a filter asks about blips',
  async (q) => {
    const page = await shown({ q });
    expect(page).not.toContain('Team radar');
    expect(page).not.toContain('Team work');
    expect(page).toContain('0 matches');
    expect(page).toContain('Nothing matches');
  },
);
