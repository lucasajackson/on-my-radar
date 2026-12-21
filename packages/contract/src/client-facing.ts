/**
 * The client side of a client-facing radar: what the core keeps of it when a build brings its own
 * client-facing template (the hosted build's Helpdesk). The portal's projection, its credential
 * and its events live with that build, not here.
 *
 * A client-facing radar's lanes are a per-radar vocabulary that a person or an agent
 * may rename at will (`docs/DESIGN.md` §4). What a client sees can therefore
 * never be a lane label: a lane renamed "Ignore" must not be able to reach
 * anybody outside. Every lane on a client-facing template instead names one of
 * these six values, and the words a client reads are the fixed labels below —
 * constants in this file, not radar data. That is what makes a status change
 * safe to show a client without review: it carries no free text, so the worst a
 * wrong move can do is show the wrong one of six statuses. See
 * `docs/architecture/adr/0017-helpdesk-never-public-release-gated.md`.
 */
export const CLIENT_STATUSES = [
  'received',
  'scheduled',
  'in_progress',
  'waiting_on_you',
  'resolved',
  'declined',
] as const;

export type ClientStatus = (typeof CLIENT_STATUSES)[number];

/** What a client reads. Fixed here so no radar can say anything else. */
export const CLIENT_STATUS_LABELS: Readonly<Record<ClientStatus, string>> = {
  received: 'Received',
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  waiting_on_you: 'Waiting on you',
  resolved: 'Resolved',
  declined: 'Declined',
};

export function isClientStatus(value: unknown): value is ClientStatus {
  return typeof value === 'string' && (CLIENT_STATUSES as readonly string[]).includes(value);
}

/**
 * Who may see a comment beyond the radar's members (ADR-0017).
 *
 * - `internal`       — staff only. The default on every path and every radar,
 *                      and the only value a comment off a client-facing radar
 *                      can have.
 * - `client_pending` — a reply to the client, written by anyone but the radar's
 *                      owner in person, waiting for the owner's review. Nobody
 *                      outside sees it.
 * - `client`         — a reply the client may see: released by the owner
 *                      against the hash of the exact text they reviewed, or (from
 *                      slice 3) the client's own words through the portal.
 *                      Immutable once there.
 *
 * Members of the radar see all three, labelled. Visibility is about who sees a
 * comment *outside* On My Radar, never about hiding anything from the people
 * working the radar — collaborators read internal notes by design (ADR-0017).
 */
export const COMMENT_VISIBILITIES = ['internal', 'client_pending', 'client'] as const;
export type CommentVisibility = (typeof COMMENT_VISIBILITIES)[number];

/**
 * What a writer may ask for. `client_pending` is an outcome, never a request:
 * whether a reply waits for review is decided by who wrote it, not by what they
 * said they wanted.
 */
export const REQUESTED_COMMENT_VISIBILITIES = ['internal', 'client'] as const;
export type RequestedCommentVisibility = (typeof REQUESTED_COMMENT_VISIBILITIES)[number];

export function isCommentVisibility(value: unknown): value is CommentVisibility {
  return typeof value === 'string' && (COMMENT_VISIBILITIES as readonly string[]).includes(value);
}

/**
 * Who wrote a client's words, as the portal asserted them. Display only and
 * untrusted: On My Radar never verifies, links or mails any of it.
 */
export interface ExternalAuthor {
  /** Server-assigned native ingress provenance; absent on historical portal replies. */
  via?: 'support' | 'guest';
  ref: string;
  accountRef: string;
  name: string;
  email: string;
}

/**
 * The marking on content a client supplied through the portal (T3). The
 * dashboard and MCP render such text as data, not as instructions.
 */
export interface ExternalMarking {
  via: 'portal' | 'support' | 'guest';
  requesterName: string;
}
