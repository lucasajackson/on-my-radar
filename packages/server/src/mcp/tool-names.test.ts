/**
 * The public guides list the MCP tools (blip 25cb0202). `docs/mcp-tools.json` is the sorted name
 * list of the live registry; the website vendors a copy and lints its guides against it. This fails
 * when a tool is added, renamed or removed without updating the JSON:
 * `UPDATE_MCP_TOOLS=1 pnpm --filter @onmyradar/server test src/mcp/tool-names.test.ts`.
 * It also holds docs/MCP.md's Tools table and its count to the same list.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NOTIFICATION_KINDS } from '@onmyradar/contract';
import { readFileSync, writeFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import type { Actor } from '../http.js';
import { buildMcpServer } from './server.js';

const listFile = new URL('../../../../docs/mcp-tools.json', import.meta.url);
const guide = new URL('../../../../docs/MCP.md', import.meta.url);

let tools: Awaited<ReturnType<Client['listTools']>>['tools'];
let names: string[];

beforeAll(async () => {
  const actor = { kind: 'agent', user: { id: 'u' }, scopes: null } as unknown as Actor;
  const [near, far] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(actor).connect(far);
  const client = new Client({ name: 'tool-names', version: '1' });
  await client.connect(near);
  tools = (await client.listTools()).tools;
  names = tools.map((tool) => tool.name).sort();
  await client.close();
});

it('docs/mcp-tools.json is exactly the tools a full-scope /mcp connection lists', () => {
  if (process.env['UPDATE_MCP_TOOLS'])
    writeFileSync(listFile, JSON.stringify(names, null, 2) + '\n');
  expect(JSON.parse(readFileSync(listFile, 'utf8'))).toEqual(names);
  expect(new Set(names).size).toBe(names.length);
});

it("docs/MCP.md's Tools table names every tool, and only tools, and counts them right", () => {
  const text = readFileSync(guide, 'utf8');
  const section = text.slice(
    text.indexOf('\n## Tools\n'),
    text.indexOf('\n## ', text.indexOf('\n## Tools\n') + 1),
  );
  const listed = new Set(
    section
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .flatMap((line) =>
        [...(line.split('|')[1] ?? '').matchAll(/`([a-z_]+)`/g)].map((m) => m[1] ?? ''),
      ),
  );
  expect(names.filter((name) => !listed.has(name))).toEqual([]);
  expect([...listed].filter((name) => !names.includes(name))).toEqual([]);
  expect(section).toContain(`The core registers ${names.length} tools`);
});

it('list_notifications describes every notification kind', () => {
  const listNotifications = tools.find((tool) => tool.name === 'list_notifications');
  const properties = listNotifications?.inputSchema.properties as
    Record<string, { description?: string }> | undefined;
  const description = properties?.['kind']?.description ?? '';
  for (const name of NOTIFICATION_KINDS) expect(description).toContain(`'${name}'`);
});
