// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { formatDate, formatDateTime, formatTime } from '../lib/format';
import { GuestSupportRevoke } from './guest-support-revoke';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);

it('asks in a confirmation dialog before revoking, and Cancel keeps the link', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const revoke = vi.spyOn(api.guestSupportStaff, 'revoke').mockResolvedValue(undefined as never);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<GuestSupportRevoke requestId="r1" />));
  await act(async () => button('Revoke guest conversation link')?.click());
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('lose access');
  await act(async () => button('Cancel')?.click());
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(revoke).not.toHaveBeenCalled();
  await act(async () => button('Revoke guest conversation link')?.click());
  await act(async () => button('Confirm revocation')?.click());
  expect(revoke).toHaveBeenCalledWith('r1');
  expect(document.querySelector('[role=dialog]')).toBeNull();
  expect(host.querySelector('[role=status]')?.textContent).toContain('revoked');
  act(() => root.unmount());
});

it('formats dates as the locale does', () => {
  const at = '2026-03-04T15:06:00.000Z';
  const d = new Date(at);
  expect(formatDate(at)).toBe(d.toLocaleDateString());
  expect(formatDate(at, { month: 'short', day: 'numeric' })).toBe(
    d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
  );
  expect(formatDateTime(d)).toBe(d.toLocaleString());
  expect(formatTime(d.getTime(), { hour: 'numeric', minute: '2-digit' })).toBe(
    d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
  );
});
