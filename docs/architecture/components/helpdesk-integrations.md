# Component: M18 Helpdesk and integrations

Status: Draft · Version 0.3 · As built at `1da464c4` (2026-12-30) · The core serves no helpdesk route or tool; what stays is the schema, its triggers, the `omr_int_` credential check, `requireEnrolledRadar` and the client-facing rules

## 1. Responsibility

The client side of a client-facing radar, as far as the core carries it. An integration is a credential that may reach a whitelisted projection of requests on enrolled client-facing radars and receive ids-only events. The core mounts none of those routes: a build that wants them registers them through the server extension seam with `credential: 'integration'`, and only then does an `omr_int_…` bearer resolve to anybody (`auth/middleware.ts`). Staff and agent replies reach a client only when the owner releases them (M7).

**Depends on:** M3 (`requireEnrolledRadar`), M5, M7, M11.

**Used by:** An extension that registers integration routes; M7 and M23 (the client-facing fence).

**Invariants (and what enforces each):**

- An `omr_int_…` credential resolves only on an extension route declared `credential: 'integration'`, and only while it is unrevoked, unexpired and its owner's account is open; anywhere else it is nobody (`auth/middleware.ts`, `auth/integration.ts`).
- Client-supplied fields are fenced at MCP result boundaries (`services/client-facing.ts`).
- Revocation is terminal and removes all enrolments; deletion of an integration is refused by trigger `integrations_guard` (function `omr_integrations_guard`), except in a user-deletion cascade; expiry is at most 90 days by CHECK.
- Events are appended by triggers on `blips`, `blip_comments` and `integration_radars` in the same transaction as the change, are immutable (`omr_integration_events_immutable`) and carry only ids (`drizzle/0047_helpdesk_events.sql`).
- `helpdesk_requests` ties provenance (portal, support or guest) to its columns by CHECK.

## 2. Owned data

| Owned                                           | Kind  | Notes                                             |
| ----------------------------------------------- | ----- | ------------------------------------------------- |
| `integrations`                                  | table |                                                   |
| `integration_radars`                            | table |                                                   |
| `integration_events`                            | table |                                                   |
| `integration_deliveries`                        | table |                                                   |
| `integration_delivery_attempts`                 | table |                                                   |
| `integration_idempotency`                       | table |                                                   |
| `integration_scope_windows`                     | table |                                                   |
| `helpdesk_requests`                             | table |                                                   |
| `packages/server/src/services/client-facing.ts` | file  | Thread clocks, request markings and the MCP fence |
| `packages/contract/src/client-facing.ts`        | file  | Client statuses, comment visibilities, markings   |

## 3. Interface

- **Routes and MCP tools:** none in the core.
- **Seam:** `ExtensionRoute.credential: 'integration'` (`extensions/registry.ts`) is the only way an integration credential reaches a route.
- **Configuration:** none.

## 4. Failure and degradation

- The event triggers emit only for a live (unrevoked) integration enrolled on the radar (`omr_integration_emit`), so an instance with no integration writes no events.

## 5. Known gaps and unverified facts

- No core code mints, rotates or enrols an integration, or drains `integration_events` and the delivery tables; that is left to the extension that serves the routes.
