# Contract: Cloudflare edge (client address and request ids)

Status: Draft · Version 1.1 · Owner (OMR side): M24 API edge · Owner (other side): Cloudflare (or whichever proxy the operator puts in front) · Provider ref verified against: `packages/server/src/env.ts` and `packages/server/src/app.ts` at `1da464c4`

## 1. Scope

What the API assumes about the proxy in front of it. The defaults are Cloudflare's; an operator behind another proxy changes one setting. How a deployment routes its hostname to the app is the operator's and is not described here.

## 2. Auth

None. The app trusts the client address from the header named by `TRUSTED_IP_HEADER` (default `cf-connecting-ip`) for sign-in and other per-network limits. Anyone can forge that header when the app is not behind Cloudflare, so `.env.example` and the chart tell the operator to name their own proxy's header.

## 3. Operations

| Operation  | Shape                                        | Effect | Notes                                                  |
| ---------- | -------------------------------------------- | ------ | ------------------------------------------------------ |
| Client IP  | `TRUSTED_IP_HEADER`                          | read   | Default `cf-connecting-ip`                             |
| Request id | `cf-ray` when present, else a random UUID    | read   | `app.ts`; logged and returned with errors              |
| Caching    | `Cache-Control: no-cache` on the SPA's shell | —      | The API and the UI image both send it for `index.html` |

## 4. Errors and refusals

- None: a missing header falls back (no client address, a random request id).

## 5. Idempotency, versioning and limits

- Pages `/r/<slug>` are served by the API so their metadata can come from the database; a cache in front must not share them across cookies.

## 6. Known gaps and unverified facts

- Nothing checks at boot that `TRUSTED_IP_HEADER` matches the proxy actually in front.
