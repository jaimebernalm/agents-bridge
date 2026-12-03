import manifest from '../package.json';

// package.json owns the version. A test keeps .codex-plugin/plugin.json in step with it.
export const version = manifest.version;

// Patch releases keep what the two apps exchange and store, so chats on different patches of one release line
// (1.0.3 and 1.0.5) work together. The two apps update separately; requiring equal versions stopped Codex from
// answering Claude whenever one app had the newer patch.
const releaseLine = (value: string) => /^(\d+\.\d+)\.\d+/.exec(value)?.[1] ?? null;
export const compatibleVersion = (other: unknown) =>
  typeof other === 'string' && releaseLine(other) !== null && releaseLine(other) === releaseLine(version);
