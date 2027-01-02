import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { uiSwitchRefusal } from '../extensions';
import { ApiError } from '../lib/api';
import { useSession } from '../lib/session';
import { switchWorkspace } from '../lib/workspace';
import { Empty } from './primitives';

/**
 * A link into another workspace they belong to (`other_workspace`): say where it is and
 * offer to go there, or to stay. Nothing is opened until they choose, and a switch that
 * fails says so here and leaves them where they are.
 */
function SwitchPrompt({ error, resource }: { error: ApiError; resource: string }) {
  const { workspace } = useSession();
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const target = {
    id: error.fields?.['workspaceId'] ?? '',
    name: error.fields?.['workspaceName'] ?? '',
  };
  const ask = uiSwitchRefusal();
  const { data: refusal, isLoading } = useQuery({
    queryKey: ['switch-refusal', target.id],
    queryFn: async () => {
      try {
        return (await ask?.(target.id)) ?? null;
      } catch (err) {
        // Not knowing is no reason to withhold the button: the switch itself still says why it failed.
        // eslint-disable-next-line no-console
        console.error('Could not ask whether this person can switch', err);
        return null;
      }
    },
    enabled: Boolean(ask),
    retry: false,
    gcTime: 0,
  });
  const go = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await switchWorkspace(target.id, window.location.pathname + window.location.search);
    } catch (err) {
      setFailed(
        err instanceof ApiError ? err.message : 'That did not work. Try again in a moment.',
      );
    }
    setBusy(false);
  };
  return (
    <div role="alert">
      <Empty
        title={`This ${resource.toLowerCase()} is in ${target.name}`}
        hint={
          failed ?? refusal ?? (workspace ? `You're in ${workspace.name}.` : 'Switch to open it.')
        }
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {isLoading || refusal ? null : (
              <button className="btn btn-accent" disabled={busy} onClick={() => void go()}>
                Switch to {target.name}
              </button>
            )}
            <Link className="btn" to="/">
              {refusal ? 'Go home' : 'Stay'}
            </Link>
          </div>
        }
      />
    </div>
  );
}

/**
 * Keep a failed read distinct from an authorized empty result or a missing
 * resource — and a refusal distinct from a failure.
 *
 * A 4xx is the server answering, with a reason, and asking again gets the same
 * answer: "check your connection and try again" on an unknown OAuth client was
 * advice that could not work. So a refusal shows the server's own message and
 * no retry; only a failure to get an answer at all (network, 5xx) offers one.
 */
export function QueryError({
  error,
  resource,
  retry,
}: {
  error: unknown;
  resource: string;
  retry: () => unknown;
}) {
  if (
    error instanceof ApiError &&
    error.code === 'other_workspace' &&
    error.fields?.['workspaceId']
  )
    return <SwitchPrompt error={error} resource={resource} />;
  const status = error instanceof ApiError ? error.status : 0;
  const missing = status === 404;
  const refused = status >= 400 && status < 500 && !missing;
  return (
    <div role="alert">
      <Empty
        title={missing ? `${resource} not found` : `Could not load ${resource.toLowerCase()}`}
        hint={
          missing
            ? 'It may have been removed, or you may no longer have access.'
            : refused && error instanceof ApiError
              ? error.message
              : 'Your data has not been changed. Check your connection and try again.'
        }
        action={
          missing || refused ? (
            <Link className="btn" to="/">
              Go home
            </Link>
          ) : (
            <button className="btn" onClick={() => void retry()}>
              Try again
            </button>
          )
        }
      />
    </div>
  );
}
