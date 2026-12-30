/**
 * The phone suite's extension hook: how a build that is not the open core (the hosted edition)
 * runs its own checks, a colour sweep for instance, inside this suite's server, seed and browser
 * rather than beside it. docs/PHONE.md describes it.
 *
 * `OMR_PHONE_EXTENSIONS` is a comma-separated list of modules (a path, absolute or relative to the
 * working directory, or a package name). Each exports a `PhoneExtension`, or an array of them, as
 * its default export. With the variable unset or empty nothing is loaded and the suite does
 * exactly what it did before.
 */
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from 'puppeteer-core';
import type { Seeded } from './seed.js';
import type { PhoneSignIn } from './sign-in.js';
import type { SweepResult } from './sweep.js';

export interface PhoneExtensionContext {
  /** The suite's own page, signed in as the seeded owner. It is left as the last core sweep had it. */
  page: Page;
  outDir: string;
  seeded: Seeded;
  baseUrl: string;
  databaseUrl: string;
}

export interface PhoneExtension {
  name: string;
  /**
   * Runs once, after every core sweep (phone at 390, then the desktop widths), on the same server
   * and seed. It sets the user agent and viewport it needs (the page is not reset for it), and its
   * checks, failures and notes join the core's: any failure fails the run.
   */
  sweep: (context: PhoneExtensionContext) => Promise<SweepResult>;
  /**
   * How the suite signs a person in, for a server that does not take the core's emailed code
   * from it. Given, it replaces the emailed code everywhere the suite signs someone in, the seed
   * included; at most one extension may give one.
   */
  signIn?: PhoneSignIn;
}

const isExtension = (value: unknown): value is PhoneExtension =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as PhoneExtension).name === 'string' &&
  typeof (value as PhoneExtension).sweep === 'function' &&
  ['undefined', 'function'].includes(typeof (value as PhoneExtension).signIn);

/** The extensions `OMR_PHONE_EXTENSIONS` names, in order. A module that cannot be loaded throws. */
export async function loadPhoneExtensions(
  specifiers: string | undefined = process.env['OMR_PHONE_EXTENSIONS'],
): Promise<PhoneExtension[]> {
  const loaded: PhoneExtension[] = [];
  for (const raw of (specifiers ?? '').split(',')) {
    const specifier = raw.trim();
    if (!specifier) continue;
    const target =
      specifier.startsWith('.') || isAbsolute(specifier)
        ? pathToFileURL(resolve(specifier)).href
        : specifier;
    const mod = (await import(target)) as { default?: unknown };
    const exported = mod.default;
    for (const extension of Array.isArray(exported) ? exported : [exported]) {
      if (!isExtension(extension))
        throw new Error(
          `OMR_PHONE_EXTENSIONS: ${specifier} must export a { name, sweep, signIn? } (or a list of them) as its default`,
        );
      loaded.push(extension);
    }
  }
  if (loaded.filter((extension) => extension.signIn).length > 1)
    throw new Error('OMR_PHONE_EXTENSIONS: more than one extension gives a signIn');
  return loaded;
}

/** Every extension's sweep, in order, merged into one result. Empty when there are none. */
export async function runPhoneExtensions(
  extensions: readonly PhoneExtension[],
  context: PhoneExtensionContext,
): Promise<SweepResult> {
  const checks: SweepResult['checks'][number][] = [];
  const failures: string[] = [];
  const notes: unknown[] = [];
  for (const extension of extensions) {
    console.log(`[phone] running the ${extension.name} extension`);
    const result = await extension.sweep(context);
    checks.push(...result.checks);
    failures.push(...result.failures);
    notes.push(...result.notes);
  }
  return { checks, failures, notes };
}
