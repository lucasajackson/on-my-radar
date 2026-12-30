/**
 * How the suite signs a person in through the API, for the session cookie its requests and its
 * browser carry. By default it is the emailed-code flow: with NODE_ENV !== production and no
 * RESEND_API_KEY the six-digit code comes back in the response instead of being emailed, the
 * documented development behaviour. A build whose server signs people in another way passes its
 * own function as a `PhoneExtension`'s `signIn` (docs/PHONE.md); every sign-in here then uses it.
 */

/** Signs `email` in on the server at `baseUrl` and returns its session cookie as `name=value`. */
export type PhoneSignIn = (baseUrl: string, email: string) => Promise<string>;

let hostSignIn: PhoneSignIn | undefined;

/** Uses `signIn` for every sign-in from here on; `undefined` goes back to the emailed code. */
export function useSignIn(signIn: PhoneSignIn | undefined): void {
  hostSignIn = signIn;
}

/** The session cookie (`omr_session=…`) for `email`, through the host's sign-in if it gave one. */
export function signInCookie(baseUrl: string, email: string): Promise<string> {
  return (hostSignIn ?? emailedCodeSignIn)(baseUrl, email);
}

const pairs = (response: Response): string[] =>
  response.headers.getSetCookie().map((raw) => raw.split(';')[0] ?? '');

/** The core's emailed-code flow, with the development code the response carries. */
export async function emailedCodeSignIn(baseUrl: string, email: string): Promise<string> {
  const challenge = await fetch(baseUrl + '/api/auth/request-code', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!challenge.ok) throw new Error(`sign-in for ${email}: request-code ${challenge.status}`);
  const { devCode } = (await challenge.json()) as { devCode?: string };
  if (!devCode)
    throw new Error(
      `no devCode for ${email}: the server must run with NODE_ENV!=production and no RESEND_API_KEY`,
    );
  const verified = await fetch(baseUrl + '/api/auth/verify-code', {
    method: 'POST',
    headers: { cookie: pairs(challenge).join('; '), 'content-type': 'application/json' },
    body: JSON.stringify({ email, code: devCode }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!verified.ok) throw new Error(`sign-in for ${email}: verify-code ${verified.status}`);
  const session = pairs(verified).find((pair) => pair.startsWith('omr_session='));
  if (!session) throw new Error(`sign-in for ${email}: no session cookie`);
  return session;
}
