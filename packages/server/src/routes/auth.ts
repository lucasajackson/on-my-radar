/** Sign-in: magic-link codes over email, plus OIDC SSO. */
import { Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  handoffSchema,
  HANDOFF,
  isBearerClient,
  LOGIN_CODE,
  normalizeEmail,
  passwordLoginSchema,
  passwordResetSchema,
  requestCodeSchema,
  safeNextPath,
  setPasswordSchema,
  updateProfileSchema,
  verifyCodeSchema,
  type HandoffClient,
  type SessionClient,
  type UserDto,
} from '@onmyradar/contract';
import {
  claimInvites,
  ensureDefaultWorkspace,
  findOrCreateUser,
  findUserByEmail,
  SIGNUP_REFUSED,
  touchLastSeen,
  type UserRow,
} from '../auth/accounts.js';
import {
  chargePasswordAttempt,
  clearPasswordFailures,
  issueLoginCode,
  RateLimitedError,
  verifyLoginCode,
} from '../auth/codes.js';
import {
  changePassword,
  getPasswordHash,
  rehashPassword,
  savePassword,
  verifyPassword,
} from '../auth/password.js';
import { singleUserAccount } from '../auth/single-user.js';
import { issueHandoffCode, redeemHandoffCode } from '../auth/handoff.js';
import { randomToken, safeEqual, signFor } from '../auth/crypto.js';
import {
  buildAuthorizationRequest,
  exchangeCode,
  getEndpoints,
  OidcError,
  type OidcProfile,
} from '../auth/oidc.js';
import {
  clearSessionCookie,
  createSession,
  PasswordChangedError,
  listSessions,
  revokeOtherSessions,
  revokeAllSessions,
  revokeSession,
  revokeSessionFor,
  setSessionCookie,
} from '../auth/session.js';
import { getDb, schema } from '../db/client.js';
import { env, mailConfigured, oidcConfigured } from '../env.js';
import {
  ApiError,
  badRequest,
  clientIp,
  conflict,
  forbidden,
  notFound,
  readJson,
  tooManyRequests,
  type Ctx,
  unauthorized,
  type AppEnv,
} from '../http.js';
import {
  ExtensionError,
  hasHook,
  hookRefusal,
  signOutContinuation,
  slots,
  type CoreSignInMethod,
} from '../extensions/registry.js';
import { logger } from '../logger.js';
import { loginCodeMessage, sendMail } from '../services/mail.js';
import { networkOf } from '../services/public-request.js';
import { assertAccountOpen, emailOpen } from '../services/account-lifecycle.js';
import { assertHumanDecision } from '../services/access.js';
import { recordAudit } from '../services/audit.js';
import { and, eq } from 'drizzle-orm';

export const authRoutes = new Hono<AppEnv>();

const OIDC_COOKIE = 'omr_oidc';

export function userDto(user: UserRow): UserDto {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    state: user.state,
    isAdmin: user.isAdmin,
    theme: user.theme,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * Only same-origin relative paths may be used as a post-login destination, and
 * never an auth path — see `safeNextPath`, which the SPA applies too. Both sides
 * must agree here: a target one accepts and the other does not is how a redirect
 * loop starts.
 */
export function safeNext(next: string | undefined): string {
  return safeNextPath(next) ?? '/';
}

/**
 * A sign-in method a deployment has switched off answers as if it were not there:
 * single-user mode has one human and no sign-in step, and password sign-in is opt-in.
 */
const only =
  (on: () => boolean): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (!on()) throw notFound();
    return next();
  };
const humans = only(() => !env().SINGLE_USER_EMAIL);
const passwords = only(() => env().PASSWORD_LOGIN_ENABLED);
for (const path of ['/request-code', '/verify-code', '/handoff', '/oidc/*'])
  authRoutes.use(path, humans);
for (const path of ['/password', '/password/*']) authRoutes.use(path, passwords);

/**
 * An extension's refusal of a core sign-in method for this kind of client (`refuseSignIn`):
 * a browser is handed a cookie, any other client a token.
 */
async function signInRefusal(
  method: CoreSignInMethod,
  client: SessionClient | undefined,
): Promise<string | null> {
  if (!hasHook('refuseSignIn')) return null;
  return hookRefusal('refuseSignIn', method, isBearer(client) ? 'app' : 'browser');
}

async function assertSignInAllowed(
  method: CoreSignInMethod,
  client: SessionClient | undefined,
): Promise<void> {
  const refusal = await signInRefusal(method, client);
  if (refusal) throw new ApiError(403, 'signin_refused', refusal);
}

/** What the login screen needs to render itself. */
authRoutes.get('/config', async (c) => {
  const e = env();
  // A method an extension refuses the browser is left off the screen rather than failing on use.
  const [emailRefused, passwordRefused, oidcRefused] = await Promise.all(
    (['email', 'password', 'oidc'] as const).map((m) => signInRefusal(m, undefined)),
  );
  const endpoints = oidcConfigured(e) && !oidcRefused ? await getEndpoints() : null;
  const methods = slots('loginMethods').flatMap((s) =>
    s.value.filter((m) => m.offered?.() !== false).map((m) => ({ id: m.id, label: m.label })),
  );
  return c.json({
    email: { enabled: !emailRefused, delivers: mailConfigured(e) },
    oidc: { enabled: Boolean(endpoints), name: e.OIDC_PROVIDER_NAME },
    password: { enabled: e.PASSWORD_LOGIN_ENABLED && !passwordRefused },
    singleUser: Boolean(e.SINGLE_USER_EMAIL),
    // Sign-in methods extensions registered, mounted by `createApp`; absent when there are none.
    ...(methods.length > 0 ? { methods } : {}),
  });
});

authRoutes.get('/session', async (c) => {
  const actor = c.get('actor');
  if (!actor) {
    // Single-user mode signs in here and nowhere else; see `auth/single-user.ts`.
    const account = await singleUserAccount(c);
    if (!account) return c.json({ user: null });
    await afterSignIn(account.user, account.created);
    const { token } = await createSession(account.user, {
      userAgent: c.req.header('user-agent') ?? null,
      ip: clientIp(c),
    });
    setSessionCookie(c, token);
    return c.json({ user: userDto(account.user) });
  }
  void touchLastSeen(actor.user.id);
  return c.json({ user: userDto(actor.user) });
});

/*
 * The login challenge: a code signs in only the browser that asked for it.
 *
 * Without it, sign-in was open to login CSRF. An attacker requests a code for
 * their own address, then a page of theirs makes the victim's browser post
 * `{email, code}` to verify-code; the answer is a `Set-Cookie` for the
 * attacker's account, and everything the victim captures afterwards is filed
 * where the attacker can read it. The cross-site check in `csrf.ts` and the
 * JSON requirement in `readJson` each stop that page; this stops the attack
 * even if a browser sends neither header, because the victim's browser never
 * received the attacker's challenge.
 *
 * Stateless: the cookie names a random nonce, signed together with the address
 * it was issued for, in its own HMAC domain. Only the browser flow checks it —
 * a native client is handed a token in the body, never a cookie, so there is
 * nothing for another site to plant.
 */
const LOGIN_CHALLENGE_COOKIE = 'omr_login';

function challengeSignature(email: string, nonce: string): string {
  return signFor('login-challenge', `${normalizeEmail(email)}\n${nonce}`);
}

function setLoginChallenge(c: Ctx, email: string): void {
  const nonce = randomToken(16);
  setCookie(c, LOGIN_CHALLENGE_COOKIE, `${nonce}.${challengeSignature(email, nonce)}`, {
    httpOnly: true,
    secure: env().PUBLIC_URL.startsWith('https://'),
    sameSite: 'Lax',
    path: '/',
    maxAge: LOGIN_CODE.ttlSeconds,
  });
}

function hasLoginChallenge(c: Ctx, email: string): boolean {
  const raw = getCookie(c, LOGIN_CHALLENGE_COOKIE);
  const dot = raw?.indexOf('.') ?? -1;
  if (!raw || dot <= 0) return false;
  return safeEqual(raw.slice(dot + 1), challengeSignature(email, raw.slice(0, dot)));
}

/**
 * Always answers the same way whether or not the address has an account: the
 * response must not become an oracle for which addresses are registered.
 */
authRoutes.post('/request-code', async (c) => {
  const input = await readJson(c, requestCodeSchema);
  const ip = clientIp(c);

  let issued: { code: string; expiresAt: Date };
  try {
    issued = await issueLoginCode(input.email, ip, ip ? networkOf(ip) : null);
  } catch (err) {
    if (err instanceof RateLimitedError) {
      throw tooManyRequests(
        err.scope === 'network'
          ? 'Too many sign-in codes have been requested from your network. Try again later.'
          : 'Too many codes requested for that address. Try again in a few minutes.',
        err.retryAfterSeconds,
      );
    }
    throw err;
  }

  const message = loginCodeMessage(input.email, issued.code);
  try {
    await sendMail(message);
  } catch (err) {
    logger.error({ err }, 'sending login code failed');
    throw new ApiError(502, 'mail_failed', 'We could not send the code. Try again in a moment.');
  }

  setLoginChallenge(c, input.email);
  return c.json({
    status: 'sent',
    expiresAt: issued.expiresAt.toISOString(),
    // A dev instance with no mail provider would otherwise be unusable.
    ...(env().NODE_ENV !== 'production' && !mailConfigured(env()) ? { devCode: issued.code } : {}),
  });
});

/**
 * Spend a login code for an address: the browser's challenge cookie first, so a code
 * entered in the wrong browser burns none of the address's attempts, then the code
 * itself. Throws the refusal; returns when the code was right and is spent.
 */
async function redeemLoginCode(
  c: Ctx,
  input: { email: string; code: string; client?: SessionClient | undefined },
): Promise<void> {
  if (!isBearer(input.client) && !hasLoginChallenge(c, input.email)) {
    throw new ApiError(
      401,
      'login_challenge_missing',
      'Enter the code in the same browser you requested it from. Request a new code here if you need to.',
    );
  }
  const result = await verifyCode(c, input.email, input.code);
  if (!result.ok) {
    throw unauthorized(
      result.reason === 'too_many_attempts'
        ? 'Too many incorrect attempts. Request a new code.'
        : result.reason === 'not_found'
          ? 'That code has expired. Request a new one.'
          : 'That code is not right.',
    );
  }
}

const isBearer = (client: SessionClient | undefined) => Boolean(client && isBearerClient(client));

/** `verifyLoginCode` for this request's network, its rate-limit refusals as 429s. */
async function verifyCode(c: Ctx, email: string, code: string) {
  const ip = clientIp(c);
  try {
    return await verifyLoginCode(email, code, ip ? networkOf(ip) : null);
  } catch (err) {
    throw rateLimitRefusal(err, 'Too many incorrect codes for this address. Try again later.');
  }
}

/** A `RateLimitedError` as the 429 a person reads; anything else is passed on. */
function rateLimitRefusal(err: unknown, lockedMessage: string): Error {
  if (!(err instanceof RateLimitedError))
    return err instanceof Error ? err : new Error(String(err));
  return tooManyRequests(
    err.scope === 'network'
      ? 'Too many sign-in attempts from your network. Try again later.'
      : lockedMessage,
    err.retryAfterSeconds,
  );
}

/**
 * Every successful sign-in ends here, whichever method it used. A browser gets a
 * cookie and never sees the token. Any other client gets the token and never gets a
 * cookie: handing a native or cross-origin client a `Set-Cookie` it cannot store,
 * alongside a token it can, would leave two credentials for one session and no way
 * to tell which one signed a request.
 */
async function finishSignIn(
  c: Ctx,
  user: UserRow,
  input: {
    created: boolean;
    client?: SessionClient | undefined;
    label?: string | null | undefined;
    next?: string | undefined;
    /** The hash a password sign-in verified; the session is refused if it has changed since. */
    passwordHash?: string;
  },
): Promise<Response> {
  await afterSignIn(user, input.created);
  let session;
  try {
    session = await createSession(user, {
      userAgent: c.req.header('user-agent') ?? null,
      ip: clientIp(c),
      ...(input.client ? { client: input.client } : {}),
      ...(input.label ? { label: input.label } : {}),
      ...(input.passwordHash ? { passwordHash: input.passwordHash } : {}),
    });
  } catch (err) {
    if (err instanceof PasswordChangedError) throw unauthorized(MISS);
    throw err;
  }
  const next = safeNext(input.next);
  if (isBearer(input.client)) {
    return c.json({
      user: userDto(user),
      next,
      session: { token: session.token, expiresAt: session.expiresAt.toISOString() },
    });
  }
  // Spent: cleared before the session is set, so the session's `Set-Cookie`
  // is the last one a simple client reads.
  deleteCookie(c, LOGIN_CHALLENGE_COOKIE, { path: '/' });
  setSessionCookie(c, session.token);
  return c.json({ user: userDto(user), next });
}

authRoutes.post('/verify-code', async (c) => {
  const input = await readJson(c, verifyCodeSchema);
  await assertSignInAllowed('email', input.client);
  await redeemLoginCode(c, input);

  const existed = await findUserByEmail(input.email);
  const { user, created } = await findOrCreateUser(input.email);
  if (created) {
    await recordAudit(null, 'user.signup', 'user', user.id, { via: 'email' });
  }
  return finishSignIn(c, user, { ...input, created: created && !existed });
});

/**
 * A native app trades the one-time code its browser sign-in ended with (`HANDOFF`) for its own
 * session token, proving with the PKCE verifier that it is the app that started that sign-in.
 */
authRoutes.post('/handoff', async (c) => {
  const input = await readJson(c, handoffSchema);
  const userId = await redeemHandoffCode(input.code, input.client, input.verifier);
  const [user] = userId
    ? await getDb().select().from(schema.users).where(eq(schema.users.id, userId)).limit(1)
    : [];
  if (!user) throw unauthorized('That sign-in has expired. Sign in again.');
  // Closed in the seconds since the code was issued: no new session.
  await assertAccountOpen(user.id);
  return finishSignIn(c, user, { created: false, client: input.client, label: input.label });
});

/* -------------------------------- passwords ------------------------------- */

const MISS = 'Email or password is not right.';

/**
 * Four ways to get it wrong and one answer for all of them: no such address, an
 * address with no password, a wrong password and a closed account. Each costs
 * the limits and exactly one scrypt (`verifyPassword` runs one for a missing hash),
 * so neither the words nor the timing say which. Never creates an account.
 */
authRoutes.post('/password/login', async (c) => {
  const input = await readJson(c, passwordLoginSchema);
  await assertSignInAllowed('password', input.client);
  const ip = clientIp(c);
  try {
    await chargePasswordAttempt(input.email, ip ? networkOf(ip) : null);
  } catch (err) {
    throw rateLimitRefusal(err, 'Too many incorrect passwords for this address. Try again later.');
  }

  const user = (await emailOpen(input.email)) ? await findUserByEmail(input.email) : null;
  const stored = user ? await getPasswordHash(user.id) : null;
  const result = await verifyPassword(input.password, stored);
  if (!user || !result.ok) throw unauthorized(MISS);

  let verified = stored;
  if (result.needsRehash && stored) {
    verified = await rehashPassword(user.id, stored, input.password);
    if (!verified) throw unauthorized(MISS);
  }
  await clearPasswordFailures(input.email);
  return finishSignIn(c, user, {
    ...input,
    created: false,
    ...(verified ? { passwordHash: verified } : {}),
  });
});

/** A password is anything long enough that is not the address itself. */
function assertUsablePassword(email: string, password: string): void {
  if (password.toLowerCase() === normalizeEmail(email))
    throw badRequest('Your password cannot be your email address.');
}

/** Forgot password: an emailed code proves the mailbox, then sets the new password and ends every session. */
authRoutes.post('/password/reset', async (c) => {
  const input = await readJson(c, passwordResetSchema);
  await assertSignInAllowed('password', input.client);
  assertUsablePassword(input.email, input.password);
  await redeemLoginCode(c, input);

  const user = await findUserByEmail(input.email);
  if (!user)
    throw unauthorized('There is no account for that address. Sign in with a code to create one.');
  await savePassword(user.id, input.password);
  await revokeAllSessions(user.id);
  await clearPasswordFailures(input.email);
  return finishSignIn(c, user, { ...input, created: false });
});

/**
 * Change your password with the current one, or set the first with a code emailed to
 * you. A session only (never a token), and it ends your other sessions.
 */
authRoutes.put('/password', async (c) => {
  const actor = c.get('actor');
  if (!actor) throw unauthorized();
  assertHumanDecision(actor, 'Your password must be set by you.');
  if (actor.user.state === 'suspended') throw forbidden('This account has been suspended.');
  const input = await readJson(c, setPasswordSchema);
  assertUsablePassword(actor.user.email, input.password);

  // The proof is a fresh emailed code or, for somebody who has a password, the current one.
  const stored = await getPasswordHash(actor.user.id);
  if (input.code) {
    const result = await verifyCode(c, actor.user.email, input.code);
    if (!result.ok) throw unauthorized('That code is not right or has expired.');
  } else if (stored && input.currentPassword) {
    const ip = clientIp(c);
    try {
      await chargePasswordAttempt(actor.user.email, ip ? networkOf(ip) : null);
    } catch (err) {
      throw rateLimitRefusal(
        err,
        'Too many incorrect passwords for this address. Try again later.',
      );
    }
    if (!(await verifyPassword(input.currentPassword, stored)).ok)
      throw unauthorized('Your current password is not right.');
  } else {
    throw badRequest(
      stored
        ? 'Enter your current password or the code we emailed you.'
        : 'Enter the code we emailed you.',
    );
  }
  // Only if nothing moved while the proof was being checked: the hash is still the one it was
  // checked against and this session still exists. A request that paused after verifying cannot
  // overwrite a recovery that completed in the meantime.
  if (
    !actor.sessionId ||
    !(await changePassword(actor.user.id, actor.sessionId, stored, input.password))
  )
    throw conflict('Your password or sessions changed while this was in progress. Sign in again.');
  await revokeOtherSessions(actor.user.id, actor.sessionId);
  await clearPasswordFailures(actor.user.email);
  return c.json({ ok: true });
});

/**
 * The devices signed in as you, and a way to sign one out.
 *
 * The web has never had this either; it becomes necessary rather than merely
 * nice the moment a credential lives somewhere a person cannot clear by
 * quitting the browser.
 */
authRoutes.get('/sessions', async (c) => {
  const actor = c.get('actor');
  if (!actor) throw unauthorized();
  assertHumanDecision(actor, 'Account settings and signed-in devices must be managed by you.');
  const sessions = await listSessions(actor.user.id);
  return c.json({
    sessions: sessions.map((s) => ({
      id: s.id,
      client: s.client,
      label: s.label,
      userAgent: s.userAgent,
      createdAt: s.createdAt.toISOString(),
      lastUsedAt: s.lastUsedAt.toISOString(),
      expiresAt: s.expiresAt.toISOString(),
      current: s.id === actor.sessionId,
    })),
  });
});

authRoutes.delete('/sessions/:id', async (c) => {
  const actor = c.get('actor');
  if (!actor) throw unauthorized();
  assertHumanDecision(actor, 'Account settings and signed-in devices must be managed by you.');
  const id = c.req.param('id');
  const removed = await revokeSessionFor(actor.user.id, id);
  if (!removed) throw notFound('Session not found');
  // Signing out the session you are using should also drop its cookie, so the
  // browser does not keep presenting a credential the server has forgotten.
  if (id === actor.sessionId) clearSessionCookie(c);
  return c.body(null, 204);
});

/** Work every successful sign-in does, regardless of which method was used. */
async function afterSignIn(user: UserRow, isNew: boolean): Promise<void> {
  await claimInvites(user);
  if (user.state === 'active') await ensureDefaultWorkspace(user);
  if (!isNew) void touchLastSeen(user.id);
}

authRoutes.post('/logout', async (c) => {
  const actor = c.get('actor');
  // Asked before the session goes: a session a sign-in method opened is signed out there too.
  // A failing hook costs only the continuation: the session here always ends.
  let via: string | null = null;
  if (actor?.sessionId && hasHook('signOutVia')) {
    try {
      via = await signOutContinuation(actor.sessionId);
    } catch (err) {
      logger.warn({ err, sessionId: actor.sessionId }, 'sign-out continuation failed');
    }
  }
  if (actor?.sessionId) await revokeSession(actor.sessionId);
  clearSessionCookie(c);
  return c.json({ ok: true, ...(via ? { continue: via } : {}) });
});

authRoutes.patch('/profile', async (c) => {
  const actor = c.get('actor');
  if (!actor) throw unauthorized();
  assertHumanDecision(actor, 'Account settings and signed-in devices must be managed by you.');
  // Waitlisted people may set their name and theme in the waiting room; a
  // suspended account can still sign in (to be told it is suspended) but
  // changes nothing, its own profile included.
  if (actor.user.state === 'suspended') throw forbidden('This account has been suspended.');
  const input = await readJson(c, updateProfileSchema);
  const [updated] = await getDb()
    .update(schema.users)
    .set({
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.theme !== undefined ? { theme: input.theme } : {}),
      updatedAt: new Date(),
    })
    .where(eq(schema.users.id, actor.user.id))
    .returning();
  return c.json({ user: userDto(updated ?? actor.user) });
});

/* ---------------------------------- OIDC --------------------------------- */

interface OidcStateCookie {
  state: string;
  verifier: string;
  nonce: string;
  next: string;
  sig: string;
}

function sealOidcState(state: string, verifier: string, nonce: string, next: string): string {
  const sig = signFor('oidc-state', `${state}.${verifier}.${nonce}.${next}`);
  return Buffer.from(JSON.stringify({ state, verifier, nonce, next, sig }), 'utf8').toString(
    'base64url',
  );
}

function openOidcState(raw: string): OidcStateCookie | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as OidcStateCookie;
    if (!parsed.state || !parsed.verifier || !parsed.nonce || typeof parsed.sig !== 'string')
      return null;
    // The cookie is httpOnly, but signing it means a leaked or forged cookie
    // still cannot substitute an attacker's verifier for the user's.
    const expected = signFor(
      'oidc-state',
      `${parsed.state}.${parsed.verifier}.${parsed.nonce}.${parsed.next}`,
    );
    if (!safeEqual(parsed.sig, expected)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Who an SSO sign-in is. The identity (issuer, subject) is the key; the email
 * is only ever a way to *attach* a first identity to an account that has none,
 * and only when the IdP vouched for the address. Anything else that would end
 * with the SSO subject controlling an account it was not already linked to is
 * refused rather than resolved quietly.
 */
async function resolveIdentityUser(
  provider: string,
  profile: IdentityProfile,
): Promise<{ user: UserRow; created: boolean } | { refusal: string }> {
  const db = getDb();
  const extras = { name: profile.name, avatarUrl: profile.avatarUrl };
  const sameIssuer = and(
    eq(schema.identities.provider, provider),
    eq(schema.identities.issuer, profile.issuer),
  );

  let [linked] = await db
    .select({ id: schema.identities.id, userId: schema.identities.userId })
    .from(schema.identities)
    .where(and(sameIssuer, eq(schema.identities.subject, profile.subject)))
    .limit(1);
  if (!linked && profile.legacySubject) {
    // A row written before ID tokens were verified is keyed by what userinfo
    // called the person. Find it, and re-key it to the token's subject so the
    // next sign-in is by the verified one. Never used to create an identity.
    [linked] = await db
      .select({ id: schema.identities.id, userId: schema.identities.userId })
      .from(schema.identities)
      .where(and(sameIssuer, eq(schema.identities.subject, profile.legacySubject)))
      .limit(1);
    if (linked) {
      try {
        await db
          .update(schema.identities)
          .set({ subject: profile.subject })
          .where(eq(schema.identities.id, linked.id));
      } catch (err) {
        // A concurrent sign-in re-keyed it first (unique violation); the row is
        // still the same person's, so this sign-in proceeds.
        logger.debug({ err }, 'oidc legacy identity re-key lost a race');
      }
    }
  }
  if (linked) {
    const [owner] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, linked.userId))
      .limit(1);
    if (owner) return findOrCreateUser(owner.email, extras);
  }

  const existing = await findUserByEmail(normalizeEmail(profile.email));
  if (existing) {
    const [other] = await db
      .select({ id: schema.identities.id })
      .from(schema.identities)
      .where(and(sameIssuer, eq(schema.identities.userId, existing.id)))
      .limit(1);
    if (other) {
      logger.warn(
        { userId: existing.id },
        'oidc sign-in refused: email belongs to another subject',
      );
      return {
        refusal:
          'That email address is already linked to a different SSO account, so this sign-in was refused.',
      };
    }
  }
  // `OIDC_TRUST_IDP_EMAIL` is the operator vouching for the address when the IdP
  // does not (some providers send no email_verified). It decides only this first
  // link/create, and the takeover refusal above has already run.
  if (!profile.emailVerified && !(provider === 'oidc' && env().OIDC_TRUST_IDP_EMAIL)) {
    logger.warn({ existing: Boolean(existing) }, 'oidc sign-in refused: email not verified');
    return {
      refusal:
        'Your SSO provider has not verified this email address, so we cannot sign you in with it. Sign in with an emailed code instead.',
    };
  }

  const result = await findOrCreateUser(profile.email, extras);
  await db
    .insert(schema.identities)
    .values({
      userId: result.user.id,
      provider,
      issuer: profile.issuer,
      subject: profile.subject,
    })
    .onConflictDoNothing();
  // A concurrent sign-in may have attached this subject elsewhere first.
  const [attached] = await db
    .select({ userId: schema.identities.userId })
    .from(schema.identities)
    .where(and(sameIssuer, eq(schema.identities.subject, profile.subject)))
    .limit(1);
  if (attached?.userId !== result.user.id) {
    return {
      refusal: 'That SSO account is linked to a different user, so this sign-in was refused.',
    };
  }
  return result;
}

authRoutes.get('/oidc/start', async (c) => {
  const refused = await signInRefusal('oidc', undefined);
  if (refused) return c.redirect(`/login?error=${encodeURIComponent(refused)}`);
  const request = await buildAuthorizationRequest();
  if (!request) throw badRequest('SSO is not configured on this server');

  const next = safeNext(c.req.query('next'));
  setCookie(
    c,
    OIDC_COOKIE,
    sealOidcState(request.state, request.codeVerifier, request.nonce, next),
    {
      httpOnly: true,
      secure: env().PUBLIC_URL.startsWith('https://'),
      sameSite: 'Lax',
      path: '/',
      maxAge: 10 * 60,
    },
  );
  return c.redirect(request.url);
});

authRoutes.get('/oidc/callback', async (c) => {
  const sealed = getCookie(c, OIDC_COOKIE);
  deleteCookie(c, OIDC_COOKIE, { path: '/' });

  const fail = (reason: string) => c.redirect(`/login?error=${encodeURIComponent(reason)}`);

  const providerError = c.req.query('error');
  if (providerError) return fail(c.req.query('error_description') ?? providerError);

  const stored = sealed ? openOidcState(sealed) : null;
  if (!stored) return fail('Your sign-in attempt expired. Try again.');
  const refused = await signInRefusal('oidc', undefined);
  if (refused) return fail(refused);

  const returnedState = c.req.query('state');
  const code = c.req.query('code');
  if (!code || !returnedState || !safeEqual(returnedState, stored.state)) {
    return fail('That sign-in response could not be verified. Try again.');
  }

  let profile;
  try {
    profile = await exchangeCode(code, stored.verifier, stored.nonce);
  } catch (err) {
    logger.warn({ err }, 'oidc code exchange failed');
    return fail(err instanceof OidcError ? err.message : 'SSO sign-in failed. Try again.');
  }

  return finishIdentitySignIn(c, 'oidc', profile, stored.next);
});

/** Who an identity provider says signed in. `legacySubject` is the core OIDC client's alone. */
export type IdentityProfile = Pick<
  OidcProfile,
  'subject' | 'issuer' | 'email' | 'emailVerified' | 'name' | 'avatarUrl'
> & { legacySubject?: string | null };

/** A native app started this sign-in: end it with a handoff code for that app (`HANDOFF`). */
export interface NativeHandoff {
  client: HandoffClient;
  challenge: string;
}

/**
 * How a sign-in method an extension registered (`extensions/registry.ts`) signs a person in, and
 * the only way it can: through `identities`, keyed by the method's own id as the provider, so it
 * can never answer for an identity the core's SSO or another method holds. `next` must already
 * have passed through `safeNext`.
 */
export async function signInWithIdentity(
  c: Ctx,
  methodId: string,
  profile: IdentityProfile,
  next: string,
  /** Runs with the new browser session's id before the response is sent; never for a handoff. */
  onSession?: (sessionId: string) => Promise<void>,
  /** Opens no browser session: redirects to `HANDOFF.path` with a code for this app. */
  handoff?: NativeHandoff,
): Promise<Response> {
  if (!slots('loginMethods').some((s) => s.value.some((m) => m.id === methodId)))
    throw new ExtensionError(`"${methodId}" is not a registered sign-in method`);
  // Single-user mode signs in through `/api/auth/session` and nowhere else.
  if (env().SINGLE_USER_EMAIL)
    return c.redirect(
      `/login?error=${encodeURIComponent('This server signs in one person only.')}`,
    );
  return finishIdentitySignIn(c, methodId, profile, next, onSession, handoff);
}

/**
 * Bind the person an identity provider vouched for (`resolveIdentityUser`), then open a browser
 * session and go to `next`. The core's SSO callback and every extension sign-in method end here.
 */
async function finishIdentitySignIn(
  c: Ctx,
  provider: string,
  profile: IdentityProfile,
  next: string,
  onSession?: (sessionId: string) => Promise<void>,
  handoff?: NativeHandoff,
): Promise<Response> {
  const fail = (reason: string) => c.redirect(`/login?error=${encodeURIComponent(reason)}`);
  let resolved;
  try {
    resolved = await resolveIdentityUser(provider, profile);
  } catch (err) {
    // An extension's sign-up policy said no (`auth/accounts.ts`): say so on the login screen.
    if (err instanceof ApiError && err.code === SIGNUP_REFUSED) return fail(err.message);
    throw err;
  }
  if ('refusal' in resolved) return fail(resolved.refusal);
  const { user, created } = resolved;

  if (created) {
    await recordAudit(null, 'user.signup', 'user', user.id, { via: provider });
  }
  await afterSignIn(user, created);

  if (handoff) {
    const code = await issueHandoffCode(user.id, handoff);
    return c.redirect(`${HANDOFF.path}?handoff=${encodeURIComponent(code)}`);
  }
  const { id, token } = await createSession(user, {
    userAgent: c.req.header('user-agent') ?? null,
    ip: clientIp(c),
  });
  if (onSession) await onSession(id);
  setSessionCookie(c, token);
  return c.redirect(next || '/');
}
