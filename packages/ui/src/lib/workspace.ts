/** Choosing the workspace this browser is in (ADR-0035). */
import { uiSwitchWorkspace } from '../extensions';
import { api } from './api';

/**
 * Moves to `target`, then opens `returnTo`. A full load, not a client-side move: what the page
 * holds may belong to the workspace it is leaving. Rejects, and opens nothing, when it cannot.
 */
export async function switchWorkspace(target: string, returnTo = '/'): Promise<void> {
  const extension = uiSwitchWorkspace();
  if (extension) await extension(target, returnTo);
  else {
    await api.workspaces.choose(target);
    window.location.assign(returnTo);
  }
}
