/**
 * The UI half of the extension registry (`extensions.ts`): an extension adds pages, settings
 * sections and views; it never takes a core page, section or layout, and must register before
 * the router is built.
 */
import type { ComponentType, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SPA_ROOT_SEGMENTS } from '@onmyradar/contract';
import type { CoreProps, FrameShellProps, Replaceable, UiExtension } from './extensions';
import { DEFAULT_THEME } from './theme/test-support';

const Page = () => <p>hosted</p>;
const Core = ({ children }: { children: ReactNode }) => <div className="core">{children}</div>;
const Shell = ({ children }: FrameShellProps) => <div className="shell">{children}</div>;
const theme = (api: number) => ({ ...DEFAULT_THEME, id: 't', api });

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
    [
      'a core radar settings tab',
      [
        {
          name: 'a',
          radarSettingsTabs: [{ key: 'people', label: 'P', when: () => true, component: Page }],
        },
      ],
    ],
    [
      'a second frame shell',
      [
        { name: 'a', frame: { shell: Shell } },
        { name: 'b', frame: { shell: Shell } },
      ],
    ],
    [
      'a second not-found page',
      [
        { name: 'a', notFound: Page },
        { name: 'b', notFound: Page },
      ],
    ],
    [
      'a second sign-in page',
      [
        { name: 'a', signedOut: Page },
        { name: 'b', signedOut: Page },
      ],
    ],
    [
      'a second toast',
      [
        { name: 'a', toast: () => true },
        { name: 'b', toast: () => true },
      ],
    ],
    [
      'a second Connections',
      [
        { name: 'a', replace: { connections: Page } },
        { name: 'b', replace: { connections: Page } },
      ],
    ],
    [
      'a second Admin people',
      [
        { name: 'a', replace: { adminPeople: Page } },
        { name: 'b', replace: { adminPeople: Page } },
      ],
    ],
    [
      'a second theme',
      [
        { name: 'a', theme: theme(1) },
        { name: 'b', theme: theme(1) },
      ],
    ],
  ])('refuses %s', async (_why, list) => {
    const { registerUiExtensions } = await fresh();
    expect(() => registerUiExtensions(list)).toThrow(/taken/);
  });

  it("refuses a theme for another major of the core's theme API", async () => {
    const { registerUiExtensions, uiTheme } = await fresh();
    expect(() => registerUiExtensions([{ name: 'a', theme: theme(2) }])).toThrow(/theme API 2/);
    registerUiExtensions([{ name: 'a', theme: theme(1.1) }]);
    expect(uiTheme()?.id).toBe('t');
  });

  it('is refused once the router is built', async () => {
    const { registerUiExtensions } = await fresh();
    await import('./router');
    expect(() => registerUiExtensions([{ name: 'late' }])).toThrow(/before the router/);
  });
});

describe('what an extension adds', () => {
  it('adds pages beside /login, and settings sections', async () => {
    const { registerUiExtensions } = await fresh();
    registerUiExtensions([
      {
        name: 'hosted',
        routes: [{ path: '/home-card', component: Page }],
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
      expect.arrayContaining(['/home-card', '/_app/settings/plan']),
    );
  });

  it('adds panels to Settings → Connections, and with none adds nothing', async () => {
    const { registerUiExtensions, uiSlots } = await fresh();
    expect(uiSlots('connectionsPanels')).toEqual([]);
    registerUiExtensions([{ name: 'hosted', connectionsPanels: [Page] }]);
    expect(uiSlots('connectionsPanels')).toEqual([[Page]]);
  });

  it('never takes a core page, in a production build too', async () => {
    // The router's duplicate-route invariant; production builds drop only its message.
    vi.stubEnv('NODE_ENV', 'production');
    const { registerUiExtensions } = await fresh();
    registerUiExtensions([{ name: 'a', routes: [{ path: '/login', component: Page }] }]);
    await expect(import('./router')).rejects.toThrow(/Invariant failed/);
    vi.unstubAllEnvs();
  });

  it.each([
    ['a page', { path: '/radars' as const }],
    ['a trailing slash', { path: '/login/' as const }],
    ['a parameter over a core parameter', { path: '/radar/$otherId' as const }],
    ['a name a core parameter matches', { path: '/repo/known' as const }],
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

  it('adds a radar settings tab, shown where its `when` says', async () => {
    const { registerUiExtensions, uiSlots } = await fresh();
    registerUiExtensions([
      {
        name: 'a',
        radarSettingsTabs: [
          { key: 'extra-x', label: 'Extra X', when: (r) => r.template === 'x', component: Page },
        ],
      },
    ]);
    const [tab] = uiSlots('radarSettingsTabs').flat();
    expect(tab?.key).toBe('extra-x');
    expect(tab?.when({ template: 'x' } as never)).toBe(true);
    expect(tab?.when({ template: 'stream' } as never)).toBe(false);
  });

  it('draws a layout the core does not, and anything else unknown as the stream', async () => {
    const { registerUiExtensions } = await fresh();
    const pane = { measure: 'max-w-none', contained: true };
    registerUiExtensions([{ name: 'a', views: { gallery: { view: Page, pane } } }]);
    const { paneFor } = await import('./templates');
    expect(paneFor('gallery')).toEqual({ rail: false, ...pane });
    expect(paneFor('nobody-draws-this')).toEqual(paneFor('stream'));
  });

  it('leaves the timeline layout to the build that draws it, and reads it as the stream without one', async () => {
    const { registerUiExtensions } = await fresh();
    const { paneFor } = await import('./templates');
    // The core draws no timeline: a radar whose template names one is the stream here.
    expect(paneFor('timeline')).toEqual(paneFor('stream'));
    const pane = { measure: 'max-w-none', contained: true };
    expect(() =>
      registerUiExtensions([{ name: 'a', views: { timeline: { view: Page, pane } } }]),
    ).not.toThrow();
    expect(paneFor('timeline')).toEqual({ rail: false, ...pane });
  });
});

describe('the signed-in frame', () => {
  it.each<[string, UiExtension[]]>([
    ['nothing is registered', []],
    ['extensions fill other slots', [{ name: 'a', notFound: Page, connectionsPanels: [Page] }]],
  ])("is the core's own component, unchanged, when %s", async (_why, list) => {
    const { registerUiExtensions, signedInFrame } = await fresh();
    registerUiExtensions(list);
    expect(signedInFrame(Core)).toBe(Core);
  });

  it.each<[string, UiExtension[]]>([
    ['nothing is registered', []],
    ['extensions fill other slots', [{ name: 'a', frame: { shell: Shell } }]],
  ])('leaves the default theme standing when %s', async (_why, list) => {
    const { registerUiExtensions, uiTheme } = await fresh();
    registerUiExtensions(list);
    expect(uiTheme()).toBeUndefined();
  });

  it("is an extension's shell when one is registered, handed the core's frame", async () => {
    const { registerUiExtensions, signedInFrame } = await fresh();
    // A shell that leaves this session alone renders the core's frame as it is.
    const Choosy = ({ children, core: CoreFrame }: FrameShellProps) => (
      <CoreFrame>{children}</CoreFrame>
    );
    registerUiExtensions([{ name: 'hosted', frame: { shell: Choosy } }]);
    const Frame = signedInFrame(Core);
    expect(Frame).not.toBe(Core);
    expect(renderToStaticMarkup(<Frame>page</Frame>)).toBe(renderToStaticMarkup(<Core>page</Core>));
  });

  it('draws the shell in place of the core frame', async () => {
    const { registerUiExtensions, signedInFrame } = await fresh();
    registerUiExtensions([{ name: 'hosted', frame: { shell: Shell } }]);
    const Frame = signedInFrame(Core);
    expect(renderToStaticMarkup(<Frame>page</Frame>)).toBe('<div class="shell">page</div>');
  });
});

describe("drawn in the core's place", () => {
  const Own = () => <p>core</p>;
  const Host = ({ core: C }: CoreProps) => (
    <div className="host">
      <C />
    </div>
  );

  it.each(['signedOut', 'connections', 'adminPeople'] as const)(
    "is the core's own %s, unchanged, when nothing is registered for it",
    async (key) => {
      const { registerUiExtensions, replaced } = await fresh();
      registerUiExtensions([{ name: 'a', notFound: Page, replace: {} }]);
      expect(replaced(key, Own)).toBe(Own);
    },
  );

  it.each<[Replaceable, UiExtension]>([
    ['signedOut', { name: 'hosted', signedOut: Host }],
    ['connections', { name: 'hosted', replace: { connections: Host } }],
    ['adminPeople', { name: 'hosted', replace: { adminPeople: Host } }],
  ])("draws the extension's %s, handed the core's", async (key, extension) => {
    const { registerUiExtensions, replaced } = await fresh();
    registerUiExtensions([extension]);
    const Drawn = replaced(key, Own);
    expect(renderToStaticMarkup(<Drawn />)).toBe('<div class="host"><p>core</p></div>');
  });

  it('puts the sign-in page and Admin → People in the route table', async () => {
    const { registerUiExtensions } = await fresh();
    const SignIn = () => <p>host sign-in</p>;
    const People = () => <p>host people</p>;
    registerUiExtensions([{ name: 'hosted', signedOut: SignIn, replace: { adminPeople: People } }]);
    const { router } = await import('./router');
    const routes = router.routesById as Record<string, { options: { component?: ComponentType } }>;
    const draw = (id: string) => {
      const Drawn = routes[id]?.options.component;
      return Drawn ? renderToStaticMarkup(<Drawn />) : '';
    };
    expect(draw('/login')).toBe('<p>host sign-in</p>');
    expect(draw('/_app/admin/people')).toBe('<p>host people</p>');
  });
});
