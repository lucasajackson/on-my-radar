// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Segmented, TabNav, tabLink } from './tabs';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
});

it('marks a link strip and its current link with the neutral hooks', async () => {
  await act(async () =>
    root.render(
      <TabNav label="Sections" look="underline" className="scroll-area">
        <a href="/a" {...tabLink('underline', true)}>
          A
        </a>
        <a href="/b" {...tabLink('underline', false)}>
          B
        </a>
      </TabNav>,
    ),
  );
  const nav = host.querySelector('nav');
  expect(nav?.getAttribute('aria-label')).toBe('Sections');
  expect(nav?.dataset['omrTabs']).toBe('underline');
  expect(nav?.className).toBe('agent-tabs rv-tabs scroll-area');
  const [a, b] = [...host.querySelectorAll('a')];
  expect(a?.hasAttribute('data-omr-tab')).toBe(true);
  expect(a?.getAttribute('aria-current')).toBe('page');
  expect(a?.className).toBe('agent-tab rv-tab is-active');
  expect(b?.hasAttribute('aria-current')).toBe(false);
  expect(b?.className).toBe('agent-tab rv-tab');
});

function Harness({ as }: { as: 'buttons' | 'tabs' }) {
  const [value, setValue] = useState<'one' | 'two' | 'three'>('one');
  return (
    <Segmented
      as={as}
      label="Pick"
      panelId="panel"
      value={value}
      onChange={setValue}
      options={[
        { value: 'one', label: 'One' },
        { value: 'two', label: 'Two', disabled: true },
        { value: 'three', label: 'Three' },
      ]}
    />
  );
}

it('is a pressed group of buttons by default', async () => {
  await act(async () => root.render(<Harness as="buttons" />));
  const group = host.querySelector('[data-omr-segmented]');
  expect(group?.getAttribute('role')).toBe('group');
  const buttons = [...host.querySelectorAll('button')];
  expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false']);
  expect(buttons[1]?.disabled).toBe(true);
  await act(async () => buttons[2]?.click());
  expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'false', 'true']);
  expect(buttons[2]?.className).toBe('is-on');
});

it('as tabs, is a tablist the arrows move through, past a disabled tab', async () => {
  await act(async () => root.render(<Harness as="tabs" />));
  expect(host.querySelector('[data-omr-segmented]')?.getAttribute('role')).toBe('tablist');
  const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role=tab]')];
  expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
  expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
  expect(tabs[0]?.getAttribute('aria-controls')).toBe('panel');
  tabs[0]?.focus();
  await act(async () =>
    tabs[0]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })),
  );
  expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'false', 'true']);
  expect(document.activeElement).toBe(tabs[2]);
  await act(async () =>
    tabs[2]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })),
  );
  expect(document.activeElement).toBe(tabs[0]);
});

it('shows every option and lets none be chosen while disabled', async () => {
  let chosen = 0;
  await act(async () =>
    root.render(
      <Segmented
        label="Locked"
        disabled
        value="a"
        onChange={() => (chosen += 1)}
        options={[
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ]}
      />,
    ),
  );
  const buttons = [...host.querySelectorAll('button')];
  expect(buttons.every((b) => b.disabled)).toBe(true);
  await act(async () => buttons[1]?.click());
  expect(chosen).toBe(0);
});
