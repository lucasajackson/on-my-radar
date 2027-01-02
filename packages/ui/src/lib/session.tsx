/** Who is signed in, and the app-wide radar list both the shell and routes read. */
import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import {
  useQuery,
  useQueryClient,
  type Query,
  type QueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type {
  RadarDto,
  SessionWorkspaceDto,
  TopicDto,
  UserDto,
  WorkspaceRefDto,
} from '@onmyradar/contract';
import { useNavigate } from '@tanstack/react-router';
import { hostOwnsTheme } from '../extensions';
import { ApiError, api, showWorkspace } from './api';
import { forgetAllDrafts } from './drafts';
import { applyTheme, hasStoredTheme } from './theme';
import { notify } from '../components/primitives';

export const queryKeys = {
  session: ['session'] as const,
  authConfig: ['auth-config'] as const,
  radars: ['radars'] as const,
  radar: (id: string) => ['radar', id] as const,
  topics: ['topics'] as const,
  topic: (id: string) => ['topic', id] as const,
  topicMembers: (id: string) => ['topic-members', id] as const,
  facets: (id: string) => ['facets', id] as const,
  blips: (id: string, filters: unknown) => ['blips', id, filters] as const,
  dashboards: ['dashboards'] as const,
  tokens: ['tokens'] as const,
  grants: ['oauth-grants'] as const,
  repoAgents: ['repo-agents'] as const,
  repoAgent: (id: string) => ['repo-agent', id] as const,
  /*
    Everything else about one agent is keyed under `repo-agent-part` then its
    id, so a change invalidates the lot with one prefix and never touches a
    different agent's cache.
  */
  repoAgentParts: (id: string) => ['repo-agent-part', id] as const,
  repoAgentPart: (id: string, part: string, ...rest: unknown[]) =>
    ['repo-agent-part', id, part, ...rest] as const,
  models: (harness: string) => ['models', harness] as const,
  adminUsers: (state?: string) => ['admin-users', state ?? 'all'] as const,
  adminOverview: ['admin-overview'] as const,
  /** The whole catalog, hidden and deprecated included — the admin's view of it. */
  adminModels: ['admin-models'] as const,
  adminAgents: ['admin-agents'] as const,
  adminTokens: ['admin-tokens'] as const,
  subscriptions: (id: string) => ['subscriptions', id] as const,
  subscriptionDeliveries: (radarId: string, id: string) =>
    ['subscription-deliveries', radarId, id] as const,
  webhooks: (id: string) => ['webhooks', id] as const,
  tagBlips: (tag: string) => ['tag-blips', tag] as const,
  /** Keyed on the whole query string: the grammar is the input, so it is the key. */
  search: (q: string) => ['search', q] as const,
  /** Radar names and people the box may complete to. One call, cached. */
  searchSuggest: ['search-suggest'] as const,
  allTags: ['all-tags'] as const,
  dropBox: ['drop-box'] as const,
  comments: (blipId: string) => ['comments', blipId] as const,
  decisions: (blipId: string) => ['decisions', blipId] as const,
  /** Who can be addressed on a radar. Shared by every composer on its page. */
  members: (radarId: string) => ['members', radarId] as const,
  /** Root key, so invalidating it catches every notification list at once. */
  notificationsRoot: ['notifications'] as const,
  notifications: (filters: unknown) => ['notifications', filters] as const,
  notificationCounts: ['notification-counts'] as const,
  notificationSettings: ['notification-settings'] as const,
  /** What this browser holds for push. Local, but shared by every reader of it. */
  pushState: ['push-state'] as const,
  publicRadar: (slug: string) => ['public-radar', slug] as const,
  publicBlips: (slug: string) => ['public-blips', slug] as const,
};

interface SessionValue {
  user: UserDto | null;
  /** The account workspace this browser is in; null is none (and every signed-out state). */
  workspace: SessionWorkspaceDto | null;
  loading: boolean;
  error: Error | null;
  refresh: () => Promise<void>;
}

const SessionContext = createContext<SessionValue>({
  user: null,
  workspace: null,
  loading: true,
  error: null,
  refresh: () => Promise.resolve(),
});

export function SessionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: queryKeys.session,
    queryFn: () => api.auth.session(),
    // The session is the root of every authorization decision in the UI; a
    // stale one shows the wrong thing, so it is never served from cache silently.
    staleTime: 30_000,
    retry: false,
  });
  // What this browser kept for one person (unsent capture text, unsaved charter text, every
  // cached radar, list and drop box) is not for the next: when the signed-in account goes
  // (signed out, expired) or becomes another, say in another tab, it goes. Query keys carry no
  // user, so the cache is reset whole, all but the session that just said who this is.
  const seen = useRef<string | null | undefined>(undefined);
  const me = query.data ? (query.data.user?.id ?? null) : undefined;
  useEffect(() => {
    if (me === undefined) return;
    if (seen.current !== undefined && seen.current !== null && seen.current !== me) {
      forgetAllDrafts();
      void client.resetQueries({ predicate: (q) => q.queryKey[0] !== queryKeys.session[0] });
    }
    seen.current = me;
  }, [me, client]);
  // Every write names the workspace this page shows, and a change made in another tab replaces
  // what this one holds, some of which belonged to the old workspace.
  const workspace = query.data?.workspace ?? null;
  const shown = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!query.data) return;
    showWorkspace(workspace?.id ?? null);
    const held = { predicate: (q: Query) => q.queryKey[0] !== queryKeys.session[0] };
    if (shown.current !== undefined && shown.current !== (workspace?.id ?? null))
      // Out of none, nothing the page shows is left behind: the workspace's own is read beside it.
      void (shown.current === null ? client.invalidateQueries(held) : client.resetQueries(held));
    shown.current = workspace?.id ?? null;
  }, [query.data, workspace?.id, client]);
  // The account's Light or Dark follows it to every browser it signs in on; System, the
  // default, is taken only by a browser that has no colour scheme of its own. A host that owns
  // the theme applies its own choice, so the account's is not applied over it.
  const theme = query.data?.user?.theme;
  useEffect(() => {
    if (hostOwnsTheme()) return;
    if (theme && (theme !== 'system' || !hasStoredTheme())) applyTheme(theme);
  }, [theme]);

  return (
    <SessionContext.Provider
      value={{
        user: query.data?.user ?? null,
        workspace,
        loading: query.isLoading,
        error: query.error,
        refresh: async () => {
          await client.invalidateQueries({ queryKey: queryKeys.session });
        },
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}

/**
 * Every cached list a blip can appear in, by root key.
 *
 * Four places kept their own copy of this list and none of them had the tag
 * page on it, so a due date, a state or a pin changed from anywhere stayed stale
 * on `/t/$tag` until something else refetched it. A new surface that lists
 * blips belongs here, once.
 */
const BLIP_LIST_ROOTS = [
  queryKeys.radars,
  ['blips'],
  ['search'],
  ['tag-blips'],
  ['widget-results'],
  ['widget-blips'],
] as const;

/** Refetch everything that could be showing a blip that just changed. */
export function invalidateBlipLists(client: QueryClient, deletedId?: string): Promise<void> {
  return Promise.all(
    BLIP_LIST_ROOTS.map((queryKey) =>
      client.invalidateQueries({
        queryKey,
        predicate: (query) =>
          !deletedId ||
          !(
            query.queryKey.length === 3 &&
            query.queryKey[0] === 'blips' &&
            query.queryKey[1] === 'detail' &&
            query.queryKey[2] === deletedId
          ),
      }),
    ),
  ).then(() => undefined);
}

export function useSession(): SessionValue {
  return useContext(SessionContext);
}

/**
 * Sign out, the one way.
 *
 * It was written three times — the sidebar, Settings and the waiting room — and
 * they disagreed. The waiting room did not clear the cache, so `/login` still
 * saw the pending user and bounced straight back to `/waiting` with a full
 * reload before settling. None of them caught a failed logout, which left an
 * unhandled rejection and a button that did nothing. The cache is cleared only
 * once the server has actually ended the session; until then the person is
 * still signed in and the screen should keep saying so.
 */
export function useSignOut(): () => Promise<void> {
  const client = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    let signedOut;
    try {
      signedOut = await api.auth.logout();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'Could not sign out. Try again.', 'error');
      return;
    }
    forgetAllDrafts();
    client.clear();
    // Signed in through a method that signs out at its provider too: a top-level POST there,
    // which ends on that provider's own page. Only a same-origin auth path is followed.
    if (signedOut.continue?.startsWith('/api/auth/')) {
      const form = document.createElement('form');
      form.method = 'post';
      form.action = signedOut.continue;
      document.body.append(form);
      form.submit();
      return;
    }
    notify('Signed out');
    void navigate({ to: '/login' });
  };
}

/** True on a single-user instance, where there is nobody to sign out as and nowhere to sign in. */
export function useSingleUser(): boolean {
  const { data } = useQuery({ queryKey: queryKeys.authConfig, queryFn: () => api.auth.config() });
  return data?.singleUser === true;
}

export function useRadars(enabled = true): UseQueryResult<{ radars: RadarDto[] }> {
  return useQuery({
    queryKey: queryKeys.radars,
    queryFn: () => api.radars.list(),
    enabled,
  });
}

/**
 * Every topic the caller owns or holds a grant on.
 *
 * Read by the sidebar and the `/radars` screen to group radars, so it is fetched
 * once at the shell level like the radar list rather than per surface.
 */
export function useTopics(enabled = true): UseQueryResult<{ topics: TopicDto[] }> {
  return useQuery({
    queryKey: queryKeys.topics,
    queryFn: () => api.topics.list(),
    enabled,
    // Read by the shell on every route; renames and moves invalidate it themselves.
    staleTime: 60_000,
  });
}

/**
 * Radars grouped by topic, with the ungrouped ones last.
 *
 * Shared by the sidebar and the `/radars` screen so the two cannot drift on what
 * "grouped" means. Three rules it enforces, all of them things that have to stay
 * true once the list becomes topic-organised:
 *
 * - **The drop box is never grouped.** It cannot be in a topic at all, and it is
 *   handled separately by both callers — it is passed through here only so a
 *   caller can filter it out in one place.
 * - **Smart radars are never grouped.** They cannot be in a topic either, so
 *   they keep their own section.
 * - **A topic with nothing visible in it does not appear.** A member who has
 *   been given the grouping but no radars should not see an empty heading; the
 *   topic itself is still reachable from its own screen.
 */
export function groupByTopic(radars: RadarDto[]): {
  groups: Array<{ topic: NonNullable<RadarDto['topic']>; radars: RadarDto[] }>;
  ungrouped: RadarDto[];
} {
  const groups = new Map<string, { topic: NonNullable<RadarDto['topic']>; radars: RadarDto[] }>();
  const ungrouped: RadarDto[] = [];

  for (const radar of radars) {
    if (!radar.topic) {
      ungrouped.push(radar);
      continue;
    }
    const existing = groups.get(radar.topic.id);
    if (existing) existing.radars.push(radar);
    else groups.set(radar.topic.id, { topic: radar.topic, radars: [radar] });
  }

  return {
    groups: [...groups.values()].sort((a, b) => a.topic.name.localeCompare(b.topic.name)),
    ungrouped,
  };
}

/**
 * The workspace listed beside what is your own: the one this browser is in, unless it is switched
 * off. Null draws one unnamed list, which is all there is without workspaces.
 */
export function useListedWorkspace(): WorkspaceRefDto | null {
  const { workspace } = useSession();
  return workspace?.state === 'active' ? workspace : null;
}

/** Whether a radar or array is in this place: a workspace's id, or null for your own. */
export const isIn = (item: { workspace?: WorkspaceRefDto }, place: string | null): boolean =>
  (item.workspace?.id ?? null) === place;

/** What a list calls a place. Your own includes what was shared with you one to one. */
export const placeName = (workspace: WorkspaceRefDto | null): string => workspace?.name ?? 'Yours';

/**
 * The account's drop box, brought into existence on the first page load.
 *
 * This is the hook that was missing. `GET /api/radars/drop-box` is a GET that
 * may write — deliberately, so that asking for the drop box is the same act as
 * having one — but nothing in the SPA ever asked. `list_radars` only returns
 * radars that already exist, so for anyone who had not captured into the drop box over MCP
 * the drop box simply was not there: no sidebar entry, nowhere to drop, and
 * `read_drop_box` handing an agent an empty radar the person had never seen.
 *
 * Calling it here fixes that for **every** account rather than only new ones,
 * which is the reason the drop box is created on demand instead of at signup
 * (docs/DESIGN.md §6) — every account that already exists needs one too.
 *
 * Idempotent and race-safe on the server: a partial unique index decides, not
 * this call. `staleTime: Infinity` because a radar that exists cannot stop
 * existing by being asked for again; the sidebar's own list is what tracks its
 * name and count afterwards.
 */
export function useDropBox(enabled = true): UseQueryResult<{ radar: RadarDto }> {
  return useQuery({
    queryKey: queryKeys.dropBox,
    queryFn: () => api.radars.dropBox(),
    enabled,
    staleTime: Infinity,
    // A drop box that failed to appear must not retry in a loop behind a shell
    // the person is already using — the sidebar simply carries on without it.
    retry: 1,
  });
}
