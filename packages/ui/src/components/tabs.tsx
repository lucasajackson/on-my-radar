/**
 * The two strips the app switches views with, and the only ones it has.
 *
 * - `TabNav` is a row of links, each to its own page or section (`aria-current="page"` on the
 *   one you are on). Two looks: `pills` (settings, admin, a radar's settings) and `underline`
 *   (an agent's page).
 * - `Segmented` is a row of buttons over one value, all visible. As `buttons` it is a pressed
 *   group (`aria-pressed`); as `tabs` it is a tablist over a panel, with arrow keys.
 *
 * Hooks for a build's stylesheet: `data-omr-tabs` (its value is the look) and `data-omr-tab` on
 * a link strip, `data-omr-segmented` on a button strip. The state is in the ARIA attributes.
 * The `rv-tabs` and `rv-tab` classes remain for a stylesheet that still targets them.
 */
import { useId, type KeyboardEvent, type ReactNode, type Ref } from 'react';

export type TabLook = 'pills' | 'underline';

const STRIP: Record<TabLook, string> = { pills: 'section-tabs', underline: 'agent-tabs' };
const TAB: Record<TabLook, string> = { pills: 'section-tab', underline: 'agent-tab' };

/** A strip of links. Give each link `tabLink(look, active)`, or `tabLink(look)` with `TAB_ACTIVE`. */
export function TabNav({
  label,
  look = 'pills',
  className = '',
  navRef,
  children,
}: {
  label: string;
  look?: TabLook;
  /** Layout only, e.g. `scroll-area` or `hidden lg:flex`. */
  className?: string;
  navRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <nav
      ref={navRef}
      className={`${STRIP[look]} rv-tabs ${className}`.trim()}
      aria-label={label}
      data-omr-tabs={look}
    >
      {children}
    </nav>
  );
}

/**
 * The props of one link in a `TabNav`. Pass `active` when the page decides which tab is current;
 * leave it out and pass `activeProps={TAB_ACTIVE}` when the router does.
 */
export function tabLink(look: TabLook, active?: boolean) {
  return {
    className: `${TAB[look]} rv-tab${active ? ' is-active' : ''}`,
    'data-omr-tab': '',
    ...(active ? { 'aria-current': 'page' as const } : {}),
  };
}

/** The router's `activeProps` for a `tabLink`. */
export const TAB_ACTIVE = { className: 'is-active', 'aria-current': 'page' } as const;

/** What the one panel under a `Segmented as="tabs"` carries, for the same `idBase`. */
export interface TabPanelProps {
  role: 'tabpanel';
  id: string;
  'aria-labelledby': string;
}

/** The panel a tablist with `idBase` controls, labelled by its selected tab. */
export function tabPanelProps(idBase: string, selected: string): TabPanelProps {
  return { role: 'tabpanel', id: `${idBase}-panel`, 'aria-labelledby': `${idBase}-${selected}` };
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  disabled?: boolean;
}

/** A segmented control: one of a few, all visible. */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
  as = 'buttons',
  idBase,
  panelId,
  disabled = false,
  className = '',
  buttonClassName = '',
}: {
  value: T;
  onChange: (next: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  label: string;
  /** `buttons`: a pressed group. `tabs`: a tablist over one panel, moved through with the arrows. */
  as?: 'buttons' | 'tabs';
  /** Each button's id is `<idBase>-<value>`, so a panel can name the tab that labels it. */
  idBase?: string;
  /** With `tabs`, the id of the panel the tabs control. */
  panelId?: string;
  /** Every option shown but none can be chosen, e.g. while another mode holds the choice. */
  disabled?: boolean;
  /** More classes for the group, e.g. `rv-seg` where a host's stylesheet draws it. */
  className?: string;
  /** More classes for each button. */
  buttonClassName?: string;
}) {
  const generated = useId();
  const ids = idBase ?? generated;
  const tabs = as === 'tabs';
  const enabled = options.filter((option) => !option.disabled && !disabled);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!tabs || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const at = enabled.findIndex((option) => option.value === value);
    const next =
      event.key === 'Home'
        ? enabled[0]
        : event.key === 'End'
          ? enabled.at(-1)
          : enabled[(at + (event.key === 'ArrowRight' ? 1 : enabled.length - 1)) % enabled.length];
    if (!next) return;
    event.preventDefault();
    onChange(next.value);
    document.getElementById(`${ids}-${next.value}`)?.focus();
  };
  return (
    <div
      className={`segmented ${className}`.trim()}
      role={tabs ? 'tablist' : 'group'}
      aria-label={label}
      data-omr-segmented={as}
    >
      {options.map((option) => {
        const on = option.value === value;
        return (
          <button
            key={option.value}
            id={`${ids}-${option.value}`}
            type="button"
            className={`${buttonClassName} ${on ? 'is-on' : ''}`.trim()}
            disabled={disabled || option.disabled}
            onClick={() => onChange(option.value)}
            onKeyDown={onKeyDown}
            {...(tabs
              ? {
                  role: 'tab',
                  'aria-selected': on,
                  'aria-controls': panelId,
                  tabIndex: on ? 0 : -1,
                }
              : { 'aria-pressed': on })}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
