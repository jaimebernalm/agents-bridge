import { version } from './version';
import { registerDesktopTools } from './desktop-runtime';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { homedir } from 'node:os';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { peers, uuid } from './claude';
import { Bridge } from './bridge';
import { HeldDialogs } from './held-dialogs';
import { activateReceiver } from './activation';
import { doctor } from './doctor';
import { ownCodexParticipant } from './participants';
import { setReaderApp } from './project';
import { diagnoseTool, serverInstructions, serverName, stateFolder, tools, waitTool } from './names';
import { codexDelivery, readDesktopInfo } from './desktop';
import { claimWait, setListening, waitPaths, watchedRun } from './codex-wait';
import { readOnlyTool, writingTool } from './tool-hints';

setReaderApp('Codex');
const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex');
const stateDir = join(codexHome, 'plugin-state', stateFolder);
const ipcPath = join(codexHome, 'ipc', 'ipc.sock');
let bridge: Bridge | undefined;
let dialogs: HeldDialogs | undefined;

export function callerThread(meta: Record<string, unknown> | undefined): string {
  let turn: unknown = meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') { try { turn = JSON.parse(turn); } catch { turn = undefined; } }
  const parsed = z.object({ thread_id: uuid }).safeParse(turn);
  const candidate = parsed.success ? parsed.data.thread_id :
    meta?.['openai/threadId'] ?? meta?.['openai/thread_id'] ?? meta?.codexThreadId ?? meta?.codex_thread_id ?? meta?.threadId ?? meta?.thread_id;
  return uuid.parse(candidate);
}

function current(meta: Record<string, unknown> | undefined) {
  const id = callerThread(meta);
  if (bridge && bridge.threadId !== id) throw new Error('This MCP process is already bound to another Codex task');
  if (!bridge) {
    bridge = new Bridge(id, configDir, stateDir, join(codexHome, 'ipc', 'ipc.sock'));
    dialogs = new HeldDialogs(bridge, server);
  }
  return bridge;
}

function result(value: unknown) { return { content: [{ type: 'text' as const, text: JSON.stringify(value) }] }; }

// Codex reaches the other chat only through the collaboration tools; this server adds the receiver
// that lets Claude's messages into this chat, and the tools to check and connect it.
const server = new McpServer({ name: serverName, version }, { instructions: serverInstructions(
  `If ${diagnoseTool} finds no receiver for this chat, connect_this_chat connects it without losing the conversation.\n`
  + `Nothing can start a turn in this chat from outside, so the other chat’s messages reach it only while it waits in ${waitTool}: `
  + 'call it after you send a message that expects an answer, when a collaboration has been prepared or started for this chat, and again after handling each message, until the collaboration ends. '
  + 'Tell the person in one short sentence that this chat is listening before the first wait, because the chat shows as working meanwhile and stopping it stops the listening.') });

server.registerTool('session_start', { description: 'Bind the native SessionStart lifecycle hook and start the receiver.',
  // The hook passes the chat's folder; when it arrives empty or unexpanded, the folder Codex itself records for the chat is used.
  inputSchema: { cwd: z.string().optional() }, annotations: writingTool({ destructive: false, idempotent: true }), _meta: { ui: { visibility: [] } } }, async ({ cwd }, extra) => {
  // Codex shows nothing of a failed hook, so the reason is kept where diagnose can read it.
  const note = join(stateDir, 'session-start-error.json');
  const record = (error: string) => { try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(note, JSON.stringify({ at: new Date().toISOString(), cwd: cwd ?? null, meta: Object.keys(extra._meta ?? {}), error }), { mode: 0o600 });
  } catch { /* The hook's own failure is what matters. */ } };
  record('started and not finished');
  try {
    const threadId = callerThread(extra._meta);
    if (bridge && bridge.threadId !== threadId) throw new Error('This MCP process is already bound to another Codex task');
    const project = cwd && isAbsolute(cwd) ? cwd : (await readDesktopInfo(ipcPath, threadId, stateDir, 6000)).project;
    await activateReceiver({ threadId, project, configDir, codexHome, hookPath: join(import.meta.dir, `hook${extname(import.meta.path)}`) });
    current(extra._meta);
    dialogs?.start();
    rmSync(note, { force: true });
    return { content: [] };
  } catch (error) {
    record(error instanceof Error ? error.message : String(error));
    throw error;
  }
});

server.registerTool('connect_this_chat', { description: 'Connect this existing Codex chat to the bridge so the other chat can reach it, for a chat opened before the plugin’s hooks were trusted. Use it when the person asks or diagnose reports no receiver. Keeps the conversation and changes no permission or reception setting.',
  inputSchema: { cwd: z.string().refine(isAbsolute) }, annotations: writingTool({ destructive: false, idempotent: true }) }, async ({ cwd }, extra) => {
  const threadId = callerThread(extra._meta);
  if (bridge && bridge.threadId !== threadId) throw new Error('This MCP process is already bound to another Codex task');
  const attached = await activateReceiver({ threadId, project: cwd, configDir, codexHome, hookPath: join(import.meta.dir, `hook${extname(import.meta.path)}`) });
  current(extra._meta); dialogs?.start();
  return result(attached);
});

server.registerTool(diagnoseTool, { description: 'Check why the bridge works or not in this Codex chat and project: runtime, installation, receiver and reception. Optionally checks one other chat by peerId. Read-only: sends nothing and changes no setting.',
  inputSchema: { cwd: z.string().refine(isAbsolute), peerId: uuid.optional() }, annotations: readOnlyTool },
  async ({ cwd, peerId }, extra) => result(await doctor({ project: cwd, threadId: callerThread(extra._meta), peerId,
    configDir, codexHome, pluginRoot: dirname(import.meta.dir) })));

// A chat whose SessionStart hook did not run (Codex skips a plugin's hooks until the person trusts them again after an
// update, and says nothing) has no receiver. Its first bridge call starts one, in the folder Codex records for the chat.
async function ownReceiver(threadId: string) {
  const options = { configDir, stateDir, ipcPath };
  try { return await ownCodexParticipant(options, threadId); }
  catch (error) {
    if (peers(configDir).some(peer => peer.sessionId === threadId)) throw error;
    try {
      const project = (await readDesktopInfo(ipcPath, threadId, stateDir)).project;
      await activateReceiver({ threadId, project, configDir, codexHome, hookPath: join(import.meta.dir, `hook${extname(import.meta.path)}`) });
    } catch (failure) { if (process.env.AGENTS_BRIDGE_DEBUG) console.error('activation:', failure); throw error; }
    dialogs?.start();
    return ownCodexParticipant(options, threadId);
  }
}

// The wait holds this chat's turn open, which is the only way a message from outside can enter it. It ends when
// something arrives, when the time is up, or when the person stops the turn; what is not yet handed over stays queued.
server.registerTool(waitTool, { description: 'Wait for the other chat’s next messages and return them. A Codex chat receives nothing between turns, so call this after sending a message that expects an answer or once a collaboration is prepared for this chat, and call it again after handling what it returns, until the collaboration ends. Returns early with nothing when the time is up: call it again to keep listening. Leave maxMinutes out unless the person asked for a shorter wait: the other chat often needs several minutes, and each wait that ends empty costs a turn. Sends nothing and changes no setting.',
  inputSchema: { maxMinutes: z.number().int().min(1).max(55).optional() }, annotations: { ...readOnlyTool, idempotentHint: false } },
  async ({ maxMinutes }, extra) => {
    const threadId = callerThread(extra._meta), own = current(extra._meta);
    await ownReceiver(threadId);
    if (await codexDelivery(ipcPath) === 'push') return result({ messages: [], listening: false,
      next: 'This Codex app delivers messages to this chat on its own; no waiting is needed.' });
    const paths = waitPaths(ipcPath, stateDir), deadline = Date.now() + (maxMinutes ?? 30) * 60000;
    setListening(paths, threadId, true);
    try {
      for (let checked = 0; !extra.signal.aborted && Date.now() < deadline;) {
        const messages = claimWait(paths, threadId);
        if (messages.length) return { content: [
          { type: 'text' as const, text: JSON.stringify({ messages: messages.length, next: `The person cannot see these messages in this chat: first tell them in one or two sentences, in their language, what the other chat sent. Then handle them, answer with send_message where one asks for it, and call ${waitTool} again unless the collaboration has ended.` }) },
          ...messages.map(message => ({ type: 'text' as const, text: message.text })) ] };
        // Nothing tells a waiting chat that the other chat or the person closed the collaboration, so the wait looks:
        // once the collaboration it saw running is no longer running, there is nothing left to wait for.
        if (Date.now() - checked >= 1000) {
          checked = Date.now();
          const running = own.desktopRuns.activeFor({ provider: 'codex', sessionId: threadId }), watched = watchedRun(paths, threadId);
          if (running) { if (running !== watched) watchedRun(paths, threadId, running); }
          else if (watched) {
            watchedRun(paths, threadId, null);
            let state = 'ended';
            try { state = own.desktopRuns.status(watched, { provider: 'codex', sessionId: threadId }).state; } catch { /* Its record is enough to stop. */ }
            return result({ messages: [], ended: { runId: watched, state },
              next: `The collaboration is over (${state}), so this chat stops listening. Tell the person in their language that it ended and give them the result, reading ${tools.status} for it if needed, then end your turn. Call ${waitTool} again only if a new collaboration starts.` });
          }
        }
        await Bun.sleep(300);
      }
      return result({ messages: [], next: `Nothing arrived yet. Call ${waitTool} again to keep listening, unless the collaboration has ended or the person asked for something else.` });
    } finally { setListening(paths, threadId, false); }
  });

const desktopRuntime=registerDesktopTools(server,{configDir,stateDir,ipcPath,codexHome,pluginRoot:dirname(import.meta.dir),authenticate:async(meta)=>{
  const id=callerThread(meta);current(meta);
  const participant=await ownReceiver(id);
  return {provider:'codex',sessionId:id,pid:participant.pid,procStart:participant.procStart,project:participant.project.directory,
    binding:{method:'codex_meta',generation:id+'|'+participant.procStart,surface:participant.surface,evidence:['native_turn_metadata','process_verified_receiver']}};
}});
server.server.onclose = () => { void (async () => { await desktopRuntime.close(); await dialogs?.close(); await bridge?.close(); })()
  .catch(() => console.error('Bridge shutdown failed.')); };
await server.connect(new StdioServerTransport());
