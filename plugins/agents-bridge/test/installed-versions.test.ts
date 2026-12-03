import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginUpdate } from '../src/installed-versions';

function homes(claude: Record<string, string[]>, codex: Record<string, string[]>) {
  const root = mkdtempSync(join(tmpdir(), 'installed-versions-')),
    configDir = join(root, 'claude'),
    codexHome = join(root, 'codex');
  mkdirSync(join(configDir, 'plugins'), { recursive: true });
  writeFileSync(
    join(configDir, 'plugins', 'installed_plugins.json'),
    JSON.stringify({
      version: 2,
      plugins: Object.fromEntries(Object.entries(claude).map(([key, versions]) => [key, versions.map(version => ({ scope: 'user', version }))]))
    }),
    { mode: 0o600 }
  );
  for (const [marketplace, versions] of Object.entries(codex))
    for (const version of versions) mkdirSync(join(codexHome, 'plugins', 'cache', marketplace, 'agents-bridge', version), { recursive: true });
  return { root, configDir, codexHome };
}

test('the app with the older installed plugin is named, with the command that updates it', () => {
  const h = homes({ 'agents-bridge@jaimebernalm': ['1.0.5'], 'other@jaimebernalm': ['9.0.0'] }, { jaimebernalm: ['1.0.3'], 'openai-bundled': [] });
  try {
    const update = pluginUpdate(h.configDir, h.codexHome)!;
    expect(update.behind).toBe('codex');
    expect(update.installed).toEqual({ codex: '1.0.3', claude: '1.0.5' });
    expect(update.blocking).toBe(false);
    expect(update.command).toBe('codex plugin marketplace upgrade jaimebernalm && codex plugin add agents-bridge@jaimebernalm');
    expect(update.message).toContain('Codex has Agents Bridge 1.0.3 installed and Claude has 1.0.5');
    // The agent offers to run the update itself and waits for the person's yes.
    expect(update.message).toContain('Offer the person to update it in Codex for them');
    expect(update.message).toContain('Only if they say yes, run `' + update.command + '`');
    expect(update.message).toContain('open a new Codex chat');
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});

test('another release line blocks; versions compare by number and the newest install of each app counts', () => {
  const h = homes({ 'agents-bridge@mine': ['1.0.9', '1.0.10'] }, { mine: ['1.0.4', '1.1.0'] });
  try {
    const update = pluginUpdate(h.configDir, h.codexHome)!;
    expect(update.behind).toBe('claude');
    expect(update.installed).toEqual({ codex: '1.1.0', claude: '1.0.10' });
    expect(update.blocking).toBe(true);
    expect(update.command).toBe('claude plugin marketplace update mine && claude plugin update agents-bridge@mine');
  } finally { rmSync(h.root, { recursive: true, force: true }); }
});

test('no notice when both apps have the same version, or when an install record is missing or unreadable', () => {
  const same = homes({ 'agents-bridge@jaimebernalm': ['1.0.5'] }, { jaimebernalm: ['1.0.5'] }),
    onlyClaude = homes({ 'agents-bridge@jaimebernalm': ['1.0.5'] }, {}),
    odd = homes({ 'agents-bridge@bad name; rm': ['1.0.5'], 'agents-bridge@jaimebernalm': ['latest'] }, { jaimebernalm: ['1.0.3'] });
  try {
    expect(pluginUpdate(same.configDir, same.codexHome)).toBeNull();
    expect(pluginUpdate(onlyClaude.configDir, onlyClaude.codexHome)).toBeNull();
    expect(pluginUpdate(odd.configDir, odd.codexHome)).toBeNull();
    writeFileSync(join(same.configDir, 'plugins', 'installed_plugins.json'), 'not json');
    expect(pluginUpdate(same.configDir, same.codexHome)).toBeNull();
  } finally { for (const h of [same, onlyClaude, odd]) rmSync(h.root, { recursive: true, force: true }); }
});
