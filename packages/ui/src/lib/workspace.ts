/** Choosing the workspace this browser is in (ADR-0035). */
import { uiSwitchWorkspace } from '../extensions';
import { api } from './api';

/**
 * Moves to `target` (an id, or null for Personal), then opens `returnTo`. A full load, not a
 * client-side move: everything the page holds belonged to the workspace it is leaving.
 */
export async function switchWorkspace(target: string | null, returnTo = '/'): Promise<void> {
  const extension = uiSwitchWorkspace();
  if (extension) await extension(target, returnTo);
  else {
    await api.workspaces.choose(target);
    window.location.assign(returnTo);
  }
}
