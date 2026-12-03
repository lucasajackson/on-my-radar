-- Native sign-in handoff (HANDOFF in the contract): a one-time code an identity provider's sign-in
-- ends with when a native app started it, traded once by POST /api/auth/handoff for a session token.
-- Stored as the HMAC of the code (crypto.ts hashSecret), bound to the app's PKCE challenge, 60 s.
--
-- Rolling-safe: additive. Only new pods read or write it; an old pod never offers the handoff.
-- Re-runnable. Rollback: DROP TABLE handoff_codes.
CREATE TABLE IF NOT EXISTS handoff_codes (
  code_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client text NOT NULL,
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
