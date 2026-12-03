// Which version of the plugin each app has installed, read from the apps' own install records on this computer.
// The two apps update the plugin separately and neither tells the person when it falls behind the other, so the
// bridge says it: in list_chats, where the agent offers to run the update, and in the panel, with the command.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ownedJson } from './claude';
import { compatibleVersions } from './version';
import { displayName, pluginName } from './names';

type Installed = { version: string; marketplace: string };
export type PluginUpdate = {
  behind: 'codex' | 'claude';
  installed: { codex: string; claude: string };
  // Different patches of one release line still work together; another release line stops the collaboration.
  blocking: boolean;
  command: string;
  message: string;
};

const semver = /^(\d+)\.(\d+)\.(\d+)$/;
const parts = (version: string) => semver.exec(version)!.slice(1).map(Number) as [number, number, number];
const newer = (a: string, b: string) => {
  const x = parts(a),
    y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
const latest = (found: Installed[]) => found.sort((a, b) => newer(b.version, a.version))[0] ?? null;
// A marketplace name ends up inside a command the person runs, so only plain names are shown.
const plain = /^[A-Za-z0-9._-]+$/;

// Claude Code records every installed plugin as "<plugin>@<marketplace>" in plugins/installed_plugins.json.
function claudeInstalled(configDir: string): Installed | null {
  try {
    const record = ownedJson(join(configDir, 'plugins', 'installed_plugins.json'), 4 * 1024 * 1024) as {
      plugins?: Record<string, { version?: unknown }[]>;
    };
    return latest(
      Object.entries(record.plugins ?? {}).flatMap(([key, installs]) => {
        const [name, marketplace] = key.split('@');
        if (name !== pluginName || !marketplace || !plain.test(marketplace) || !Array.isArray(installs)) return [];
        return installs.flatMap(i => (typeof i.version === 'string' && semver.test(i.version) ? [{ version: i.version, marketplace }] : []));
      })
    );
  } catch {
    return null;
  }
}

// Codex keeps each installed plugin under plugins/cache/<marketplace>/<plugin>/<version>.
function codexInstalled(codexHome: string): Installed | null {
  const cache = join(codexHome, 'plugins', 'cache');
  try {
    return latest(
      readdirSync(cache, { withFileTypes: true }).flatMap(marketplace => {
        if (!marketplace.isDirectory() || !plain.test(marketplace.name)) return [];
        try {
          return readdirSync(join(cache, marketplace.name, pluginName), { withFileTypes: true }).flatMap(entry =>
            entry.isDirectory() && semver.test(entry.name) ? [{ version: entry.name, marketplace: marketplace.name }] : []
          );
        } catch {
          return [];
        }
      })
    );
  } catch {
    return null;
  }
}

/** Null when both apps have the same version installed, or when either install record cannot be read. */
export function pluginUpdate(configDir: string, codexHome: string): PluginUpdate | null {
  const claude = claudeInstalled(configDir),
    codex = codexInstalled(codexHome);
  if (!claude || !codex || claude.version === codex.version) return null;
  const behind = newer(claude.version, codex.version) > 0 ? 'codex' : 'claude',
    app = behind === 'codex' ? 'Codex' : 'Claude',
    command =
      behind === 'codex'
        ? `codex plugin marketplace upgrade ${codex.marketplace} && codex plugin add ${pluginName}@${codex.marketplace}`
        : `claude plugin marketplace update ${claude.marketplace} && claude plugin update ${pluginName}@${claude.marketplace}`,
    blocking = !compatibleVersions(claude.version, codex.version);
  return {
    behind,
    installed: { codex: codex.version, claude: claude.version },
    blocking,
    command,
    message:
      `${app} has ${displayName} ${behind === 'codex' ? codex.version : claude.version} installed and ` +
      `${behind === 'codex' ? 'Claude' : 'Codex'} has ${behind === 'codex' ? claude.version : codex.version}. ` +
      (blocking ? 'The two cannot work together until both are on the same release. ' : 'They still work together. ') +
      `Offer the person to update it in ${app} for them, from this chat. Only if they say yes, run \`${command}\` in your terminal ` +
      `(either app's chat can run it). Then tell them to open a new ${app} chat, because open chats keep the version they started with` +
      (behind === 'codex' ? ', and to trust the plugin’s hooks again if Codex asks.' : '.') +
      ' If you cannot run it, give them the command to run themselves.'
  };
}
