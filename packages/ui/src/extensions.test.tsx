/**
 * The UI half of the extension registry (`extensions.ts`): an extension adds pages, settings
 * sections and views; it never takes a core page, section or layout, and must register before
 * the router is built.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SPA_ROOT_SEGMENTS } from '@onmyradar/contract';
import type { UiExtension } from './extensions';

const Page = () => <p>hosted</p>;

async function fresh() {
  vi.resetModules();
  return import('./extensions');
}

afterEach(() => vi.resetModules());

describe('registering', () => {
  it.each<[string, UiExtension[]]>([
    ['the same name twice', [{ name: 'a' }, { name: 'a' }]],
    [
      'a core settings section',
      [
        {
          name: 'a',
          settingsSections: [
            { key: 'profile', label: 'P', hint: '', icon: (() => null) as never, component: Page },
          ],
        },
      ],
    ],
    ['a core layout', [{ name: 'a', views: { board: { view: Page } } }]],
  ])('refuses %s', async (_why, list) => {
    const { registerUiExtensions } = await fresh();
    expect(() => registerUiExtensions(list)).toThrow(/taken/);
  });

  it('is refused once the router is built', async () => {
    const { registerUiExtensions } = await fresh();
    await import('./router');
    expect(() => registerUiExtensions([{ name: 'late' }])).toThrow(/before the router/);
  });
});

describe('what an extension adds', () => {
  it('adds pages inside and outside the frame, and settings sections', async () => {
    const { registerUiExtensions } = await fresh();
    registerUiExtensions([
      {
        name: 'hosted',
        routes: [
          { path: '/home-card', component: Page },
          { path: '/billing', component: Page, signedIn: true },
        ],
        settingsSections: [
          {
            key: 'plan',
            label: 'Plan',
            hint: 'Your plan',
            icon: (() => null) as never,
            component: Page,
          },
        ],
      },
    ]);
    const { router } = await import('./router');
    expect(Object.keys(router.routesById)).toEqual(
      expect.arrayContaining(['/home-card', '/_app/billing', '/_app/settings/plan']),
    );
  });

  it('never takes a core page, in a production build too', async () => {
    // The router's duplicate-route invariant; production builds drop only its message.
    vi.stubEnv('NODE_ENV', 'production');
    const { registerUiExtensions } = await fresh();
    registerUiExtensions([
      { name: 'a', routes: [{ path: '/radars', component: Page, signedIn: true }] },
    ]);
    await expect(import('./router')).rejects.toThrow(/Invariant failed/);
    vi.unstubAllEnvs();
  });

  it.each([
    ['outside the frame', { path: '/radars' as const }],
    ['inside the frame', { path: '/login/' as const, signedIn: true }],
    ['a parameter over a core parameter', { path: '/radar/$otherId' as const }],
    ['a name a core parameter matches', { path: '/repo/known' as const, signedIn: true }],
  ])('never takes a core URL from %s', async (_where, page) => {
    vi.stubEnv('NODE_ENV', 'production');
    const { registerUiExtensions } = await fresh();
    registerUiExtensions([{ name: 'a', routes: [{ ...page, component: Page }] }]);
    await expect(import('./router')).rejects.toThrow(/core already has it/);
    vi.unstubAllEnvs();
  });

  it('lists every top-level page for the server, which refuses root routes under them', async () => {
    await fresh();
    const { router } = await import('./router');
    const firsts = new Set(Object.values(router.routesById).map((r) => r.fullPath.split('/')[1]));
    firsts.delete('');
    expect([...firsts].sort()).toEqual([...SPA_ROOT_SEGMENTS].sort());
  });

  it('draws a layout the core does not, and anything else unknown as the stream', async () => {
    const { registerUiExtensions } = await fresh();
    const pane = { measure: 'max-w-none', contained: true };
    registerUiExtensions([{ name: 'a', views: { gallery: { view: Page, pane } } }]);
    const { paneFor } = await import('./templates');
    expect(paneFor('gallery')).toEqual({ rail: false, ...pane });
    expect(paneFor('nobody-draws-this')).toEqual(paneFor('stream'));
  });
});
