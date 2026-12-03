import { test, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const plugin = join(import.meta.dir, '..');
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

test('package.json, the plugin manifest, and the marketplace agree on name and version', () => {
  const pkg = z.object({ name: z.string(), version: z.string() }).parse(read(join(plugin, 'package.json')));
  const manifest = z.object({ name: z.string(), version: z.string(), mcpServers: z.string() }).parse(read(join(plugin, '.codex-plugin/plugin.json')));
  const marketplace = z.object({ plugins: z.array(z.object({ name: z.string(), source: z.object({ path: z.string() }) })) })
    .parse(read(join(plugin, '../../.agents/plugins/marketplace.json')));
  expect(manifest.version).toBe(pkg.version);
  expect(manifest.name).toBe(pkg.name);
  expect(marketplace.plugins.map(entry => entry.name)).toContain(manifest.name);
  expect(existsSync(join(plugin, '../..', marketplace.plugins[0]!.source.path, '.codex-plugin/plugin.json'))).toBe(true);
});

test('the Codex manifest points at logo files that exist', () => {
  const icons = z.object({ interface: z.object({ composerIcon: z.string(), logo: z.string(), logoDark: z.string() }) })
    .parse(read(join(plugin, '.codex-plugin/plugin.json'))).interface;
  for (const path of Object.values(icons)) expect(readFileSync(join(plugin, path), 'utf8')).toStartWith('<svg');
});

test('the hooks run servers and bundles that exist', () => {
  const mcp = z.object({ mcpServers: z.record(z.string(), z.object({ args: z.array(z.string()), omit_tools_from: z.array(z.string()), tool_timeout_sec: z.number() })) }).parse(read(join(plugin, '.mcp.json')));
  // Codex otherwise defers MCP tools behind tool search or its exec tool, and a chat told to call list_chats answers
  // that it has no such tool. Omitting both surfaces keeps the bridge's tools in the model's own tool list.
  expect(mcp.mcpServers.agents_bridge!.omit_tools_from).toEqual(['deferred', 'code_mode']);
  // A Codex chat receives messages inside one long wait call (55 minutes at most), which Codex's default tool timeout would cut.
  expect(mcp.mcpServers.agents_bridge!.tool_timeout_sec).toBeGreaterThan(55 * 60);
  const hooks = JSON.stringify(read(join(plugin, 'hooks/hooks.json')));
  for (const [name, server] of Object.entries(mcp.mcpServers)) {
    for (const arg of server.args.filter(arg => arg.startsWith('./'))) expect(existsSync(join(plugin, arg))).toBe(true);
    if (hooks.includes('"type":"mcp_tool"')) expect(hooks).toContain(`"server":"${name}"`);
  }
  for (const bundle of hooks.match(/dist\/[a-z-]+\.js/g) ?? []) expect(existsSync(join(plugin, bundle))).toBe(true);
});
