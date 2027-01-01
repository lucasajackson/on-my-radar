/**
 * The browser's current workspace (ADR-0035). Thin, like every route file: who may choose which
 * is `services/workspaces.ts`. Only a browser session has one; a token or a native app does not.
 */
import { Hono } from 'hono';
import { setCurrentWorkspaceSchema } from '@onmyradar/contract';
import { forbidden, readJson, requireUser, type AppEnv } from '../http.js';
import { setCurrentWorkspace } from '../services/workspaces.js';

export const workspaceRoutes = new Hono<AppEnv>();

workspaceRoutes.put('/current', async (c) => {
  const actor = requireUser(c);
  if (!actor.viaCookie || !actor.sessionId) throw forbidden('Only a browser chooses a workspace');
  const { workspace } = await readJson(c, setCurrentWorkspaceSchema);
  const chosen = await setCurrentWorkspace(actor.sessionId, actor.user.id, workspace);
  return c.json({
    workspace: chosen ? { id: chosen.id, name: chosen.name, state: chosen.state } : null,
  });
});
