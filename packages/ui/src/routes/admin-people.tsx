/**
 * Admin → People: the waitlist queue — who is waiting, and who is already in.
 * Moved here unchanged from the old single-screen `/admin`.
 */
import { QueryError } from '../components/query-error';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ShieldMinus, ShieldOff, ShieldPlus, UserCheck } from 'lucide-react';
import type { AdminUserAction, AdminUserDto, UserState } from '@onmyradar/contract';
import { ApiError, api } from '../lib/api';
import { fullTime, relativeTime } from '../lib/format';
import { WaitlistNote } from '../components/waitlist-note';
import { queryKeys, useSession } from '../lib/session';
import { ConfirmDialog, Empty, Spinner, notify } from '../components/primitives';
import { useDocumentTitle } from '../lib/title';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const DONE: Record<AdminUserAction, string> = {
  approve: 'approved — they have been emailed',
  suspend: 'suspended',
  reinstate: 'reinstated',
  make_admin: 'is now an admin',
  remove_admin: 'is no longer an admin',
};

/** The acts here that change what a person can do straight away ask first. */
const CONFIRM = {
  suspend: {
    title: (email: string) => `Suspend ${email}?`,
    label: 'Suspend',
    body: 'Every session they hold ends at once, and they cannot use On My Radar until you reinstate them. Their radars and blips stay as they are.',
  },
  make_admin: {
    title: (email: string) => `Make ${email} an admin?`,
    label: 'Make admin',
    body: 'They can approve, suspend and reinstate accounts, change who is an admin, and see every agent and token on this instance.',
  },
  remove_admin: {
    title: (email: string) => `Remove ${email} as an admin?`,
    label: 'Remove admin',
    body: 'They keep their account, radars and blips, and lose access to Admin at once.',
  },
} as const;

const TABS: Array<{ key: UserState | 'all'; label: string }> = [
  { key: 'pending', label: 'Waiting' },
  { key: 'active', label: 'Approved' },
  { key: 'suspended', label: 'Suspended' },
  { key: 'all', label: 'Everyone' },
];

export function AdminPeopleRoute() {
  useDocumentTitle('People · Admin');
  const { user } = useSession();
  const client = useQueryClient();
  const [tab, setTab] = useState<UserState | 'all'>('pending');
  // Per account, so a double click cannot approve twice — which sent a second
  // welcome email or came back as an error toast about a state already left.
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState<{
    account: AdminUserDto;
    action: keyof typeof CONFIRM;
  } | null>(null);

  const query = useQuery({
    queryKey: queryKeys.adminUsers(tab === 'all' ? undefined : tab),
    queryFn: () => api.admin.users(tab === 'all' ? undefined : tab),
    enabled: Boolean(user?.isAdmin),
  });

  if (!user?.isAdmin) {
    return <Empty title="Admins only" hint="This screen is for account administrators." />;
  }

  const act = async (id: string, action: AdminUserAction, email: string) => {
    if (pending.has(id)) return;
    setPending((current) => new Set(current).add(id));
    try {
      await api.admin.act(id, action);
      await client.invalidateQueries({ queryKey: ['admin-users'] });
      notify(`${email} ${DONE[action]}`);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'That did not work', 'error');
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <header>
        <h2 className="text-[17px] font-semibold tracking-tight">Waitlist</h2>
        <p className="mt-1 text-[13.5px] text-[color:var(--omr-text-muted)]">
          Anyone can ask for an account. Nobody gets in until you say so.
        </p>
      </header>

      <div className="flex flex-wrap gap-1.5">
        {TABS.map(({ key, label }) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            aria-pressed={tab === key}
            className="flex items-center gap-2 rounded-full border px-3 py-1.5 text-[13px]"
            style={{
              borderColor: tab === key ? 'transparent' : 'var(--omr-line-strong)',
              background: tab === key ? 'var(--accent-fill)' : 'var(--omr-surface)',
              color:
                tab === key
                  ? 'color-mix(in srgb, var(--accent-ink) 85%, black)'
                  : 'var(--omr-text-muted)',
            }}
          >
            {label}
            {key !== 'all' && query.data?.counts[key] !== undefined ? (
              <span className="font-mono text-[10.5px] opacity-75">{query.data.counts[key]}</span>
            ) : null}
          </button>
        ))}
      </div>

      {query.isLoading ? (
        <Spinner label="Loading accounts" />
      ) : query.error ? (
        <QueryError error={query.error} resource="Accounts" retry={() => query.refetch()} />
      ) : (query.data?.users.length ?? 0) === 0 ? (
        <Empty
          title={tab === 'pending' ? 'Nobody is waiting' : 'Nothing here'}
          hint={
            tab === 'pending'
              ? 'New sign-ups will appear here for you to approve.'
              : 'No accounts in this state.'
          }
        />
      ) : (
        <ul className="panel divide-y divide-[color:var(--omr-line)]">
          {query.data?.users.map((account) => (
            <li key={account.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              {/* Wide enough to read the address; the actions wrap below it on a phone. */}
              <div className="min-w-[14rem] flex-1">
                <div className="truncate text-[14px]">
                  {account.name ?? account.email}
                  {/* The name they gave the form, beside the address it came
                      with — theirs to claim, not ours to confirm. */}
                  {account.state === 'pending' && !account.name && account.waitlist?.name ? (
                    <span className="text-[color:var(--omr-text-muted)]">
                      {' '}
                      · {account.waitlist.name}
                    </span>
                  ) : null}
                  {account.isAdmin ? <span className="instrument ml-2">admin</span> : null}
                </div>
                <div className="instrument truncate" title={fullTime(account.createdAt)}>
                  {account.name ? `${account.email} · ` : ''}
                  joined {relativeTime(account.createdAt)} ·{' '}
                  {plural(account.radarCount, 'radar', 'radars')} ·{' '}
                  {plural(account.blipCount, 'blip', 'blips')}
                </div>
                {account.state === 'pending' && account.waitlist ? (
                  <WaitlistNote waitlist={account.waitlist} />
                ) : null}
              </div>

              <div className="flex shrink-0 gap-1.5">
                {account.state === 'pending' ? (
                  <button
                    className="btn btn-accent"
                    disabled={pending.has(account.id)}
                    onClick={() => void act(account.id, 'approve', account.email)}
                  >
                    <Check className="h-4 w-4" />
                    Approve
                  </button>
                ) : null}
                {account.state === 'active' && account.id !== user.id ? (
                  <button
                    className="btn"
                    disabled={pending.has(account.id)}
                    onClick={() =>
                      setConfirming({
                        account,
                        action: account.isAdmin ? 'remove_admin' : 'make_admin',
                      })
                    }
                  >
                    {account.isAdmin ? (
                      <ShieldMinus className="h-4 w-4" />
                    ) : (
                      <ShieldPlus className="h-4 w-4" />
                    )}
                    {account.isAdmin ? 'Remove admin' : 'Make admin'}
                  </button>
                ) : null}
                {account.state === 'active' && account.id !== user.id ? (
                  <button
                    className="btn"
                    disabled={pending.has(account.id)}
                    onClick={() => setConfirming({ account, action: 'suspend' })}
                  >
                    <ShieldOff className="h-4 w-4" />
                    Suspend
                  </button>
                ) : null}
                {account.state === 'suspended' ? (
                  <button
                    className="btn"
                    disabled={pending.has(account.id)}
                    onClick={() => void act(account.id, 'reinstate', account.email)}
                  >
                    <UserCheck className="h-4 w-4" />
                    Reinstate
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      {confirming ? (
        <ConfirmDialog
          title={CONFIRM[confirming.action].title(confirming.account.email)}
          confirmLabel={CONFIRM[confirming.action].label}
          danger={confirming.action !== 'make_admin'}
          body={CONFIRM[confirming.action].body}
          onClose={() => setConfirming(null)}
          onConfirm={() => {
            const { account, action } = confirming;
            setConfirming(null);
            void act(account.id, action, account.email);
          }}
        />
      ) : null}
    </div>
  );
}
