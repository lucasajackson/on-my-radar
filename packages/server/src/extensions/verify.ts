/**
 * The boot checks that need the assembled core (`install.ts` makes the rest): build the HTTP
 * app, so a route that overlaps the core's is refused (`createApp`), and one MCP server, so a
 * tool that shares a core name is refused (`buildMcpServer`) and every route's MCP coverage
 * names a tool that exists. Both processes run it before doing anything, and only when an
 * extension is installed, so the core's own boot is untouched.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createApp } from '../app.js';
import type { Actor } from '../http.js';
import { buildMcpServer } from '../mcp/server.js';
import { ExtensionError, slots } from './registry.js';

export async function verifyExtensions(): Promise<void> {
  createApp();
  const [near, far] = InMemoryTransport.createLinkedPair();
  await buildMcpServer({
    kind: 'agent',
    user: { id: 'boot' },
    scopes: null,
  } as unknown as Actor).connect(far);
  const client = new Client({ name: 'extension-check', version: '1' });
  await client.connect(near);
  const tools = new Set((await client.listTools()).tools.map((tool) => tool.name));
  await client.close();
  for (const { extension, value } of slots('routes'))
    for (const route of value)
      if (route.coverage.tool !== undefined && !tools.has(route.coverage.tool))
        throw new ExtensionError(
          `Extension "${extension}" route ${route.path} names MCP tool "${route.coverage.tool}", which is not registered`,
        );
}
