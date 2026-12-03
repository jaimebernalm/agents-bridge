import { test, expect } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Bridge } from '../src/bridge';
import { claimWait, enqueueWait, ipcAvailable, listening, readThread, setListening, waitInputs, watchThread, waitPaths, watchedRun } from '../src/codex-wait';
import { Database } from 'bun:sqlite';
import { codexDelivery, deliverToDesktop, readDesktopInfo } from '../src/desktop';
import { codexEntrypoint, stateFolder, waitTool } from '../src/names';
import { peers } from '../src/claude';

// A Codex home as an app without desktop IPC leaves it: no ipc socket, and one record per chat.
function home() {
  const codexHome = mkdtempSync('/tmp/codex-wait-'), stateDir = join(codexHome, 'plugin-state', stateFolder), threadId = randomUUID();
  const now = new Date(), day = join(codexHome, 'sessions', String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0'));
  mkdirSync(day, { recursive: true });
  const rollout = join(day, `rollout-test-${threadId}.jsonl`);
  const write = (type: string, payload: Record<string, unknown>, at = Date.now()) =>
    appendFileSync(rollout, JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }) + '\n');
  const paths = { codexHome, stateDir }, ipcPath = join(codexHome, 'ipc', 'ipc.sock');
  return { codexHome, stateDir, threadId, rollout, write, paths, ipcPath,
    start(cwd: string, approval = 'on-request') {
      write('session_meta', { id: threadId, cwd });
      write('event_msg', { type: 'task_started' });
      write('turn_context', { cwd, approval_policy: approval, sandbox_policy: { type: approval === 'never' ? 'danger-full-access' : 'workspace-write' } });
    },
    close: () => rmSync(codexHome, { recursive: true }) };
}

test('a Codex app without IPC is told apart from one that listens', async () => {
  const h = home();
  try {
    expect(await ipcAvailable(h.ipcPath)).toBe(false);
    expect(await codexDelivery(h.ipcPath)).toBe('wait');
    expect(waitPaths(h.ipcPath)).toEqual(h.paths);
  } finally { h.close(); }
});

test('the chat’s folder, activity and permission mode come from the record Codex keeps of it', async () => {
  const h = home();
  try {
    expect(() => readThread(h.paths, h.threadId)).toThrow('no record');
    h.start(h.codexHome);
    new Bridge(h.threadId, h.codexHome, h.stateDir, h.ipcPath).close();
    expect(readThread(h.paths, h.threadId)).toEqual({ project: h.codexHome, runtime: { status: 'busy', mode: 'prompting' } });
    h.write('event_msg', { type: 'task_complete' });
    expect(readThread(h.paths, h.threadId).runtime.status).toBe('idle');
    h.write('event_msg', { type: 'task_started' });
    h.write('turn_context', { cwd: h.stateDir, approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' } });
    expect(readThread(h.paths, h.threadId)).toEqual({ project: h.stateDir, runtime: { status: 'busy', mode: 'bypass' } });
    // A long turn pushes its settings far from the end of the record; they still hold.
    appendFileSync(h.rollout, (JSON.stringify({ type: 'response_item', payload: { type: 'message', text: 'x'.repeat(4096) } }) + '\n').repeat(400));
    expect(readThread(h.paths, h.threadId)).toEqual({ project: h.stateDir, runtime: { status: 'busy', mode: 'bypass' } });
    // A chat inside its wait call can take a message, so it counts as free.
    setListening(h.paths, h.threadId, true);
    expect(listening(h.paths, h.threadId)).toBe(true);
    expect(readThread(h.paths, h.threadId).runtime.status).toBe('idle');
    setListening(h.paths, h.threadId, false);
    expect(listening(h.paths, h.threadId)).toBe(false);
    expect((await readDesktopInfo(h.ipcPath, h.threadId)).project).toBe(h.stateDir);
  } finally { h.close(); }
});

test('a message queued for a chat is handed over once, in order, and counted as its latest input', async () => {
  const h = home();
  try {
    const first = randomUUID(), second = randomUUID();
    await expect(deliverToDesktop(h.ipcPath, h.threadId, first, 'one')).rejects.toThrow('no bridge state');
    new Bridge(h.threadId, h.codexHome, h.stateDir, h.ipcPath).close();
    h.start(h.codexHome);
    h.write('event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u1' } }, Date.now() - 1000);
    expect(waitInputs(h.paths, h.threadId)).toEqual({ latest: null, consumed: [] });
    expect(await deliverToDesktop(h.ipcPath, h.threadId, first, 'one')).toEqual({ status: 'queued', turnId: null });
    enqueueWait(h.paths, h.threadId, first, 'a repeat of the same input');
    enqueueWait(h.paths, h.threadId, second, 'two');
    expect(waitInputs(h.paths, h.threadId).consumed).toEqual([]);
    expect(claimWait(h.paths, h.threadId)).toEqual([{ inputId: first, text: 'one' }, { inputId: second, text: 'two' }]);
    expect(claimWait(h.paths, h.threadId)).toEqual([]);
    expect(waitInputs(h.paths, h.threadId)).toEqual({ latest: { id: second, clientId: second },
      consumed: [{ id: first, clientId: first }, { id: second, clientId: second }] });
    // Once the person writes in the chat, the latest input is theirs again.
    h.write('event_msg', { type: 'item_completed', item: { type: 'UserMessage', id: 'u2' } }, Date.now() + 1000);
    expect(waitInputs(h.paths, h.threadId).latest).toBeNull();
  } finally { h.close(); }
});

test('watching a chat reports its changes and that it is gone when its owner process ends', async () => {
  const h = home();
  try {
    new Bridge(h.threadId, h.codexHome, h.stateDir, h.ipcPath).close();
    h.start(h.codexHome);
    const states: string[] = [], gone = Promise.withResolvers<void>();
    const owner = Bun.spawn(['sleep', '30']);
    const stop = await watchThread(h.paths, h.threadId, state => states.push(state.status), () => gone.resolve(), owner.pid);
    try {
      expect(states).toEqual(['busy']);
      h.write('event_msg', { type: 'task_complete' });
      const deadline = Date.now() + 4000;
      while (states.length < 2 && Date.now() < deadline) await Bun.sleep(50);
      expect(states).toEqual(['busy', 'idle']);
      owner.kill();
      await owner.exited;
      await Promise.race([gone.promise, Bun.sleep(4000).then(() => { throw new Error('The watch did not notice its owner ended'); })]);
    } finally { stop(); }
  } finally { h.close(); }
});

test('the wait tool starts the chat’s receiver if none runs and returns what was queued for the chat', async () => {
  const h = home();
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [process.env.UDS_MCP_TEST_ENTRYPOINT ?? join(import.meta.dir, '../src/server.ts')],
      env: { CODEX_HOME: h.codexHome, CLAUDE_CONFIG_DIR: join(h.codexHome, 'claude') } }));
    const meta = { 'x-codex-turn-metadata': JSON.stringify({ thread_id: h.threadId }) };
    const texts = (value: unknown) => (value as { content: { text: string }[] }).content.map(item => item.text);
    // No hook started a receiver for this chat: its first call does, in the folder Codex records for it.
    h.start(h.codexHome);
    const waiting = client.callTool({ name: waitTool, arguments: { maxMinutes: 1 }, _meta: meta });
    const deadline = Date.now() + 20000;
    while (!listening(h.paths, h.threadId) && Date.now() < deadline) await Bun.sleep(25);
    expect(listening(h.paths, h.threadId)).toBe(true);
    expect(peers(join(h.codexHome, 'claude')).filter(peer => peer.sessionId === h.threadId).map(peer => peer.entrypoint)).toEqual([codexEntrypoint]);
    const inputId = randomUUID();
    enqueueWait(h.paths, h.threadId, inputId, 'hello from Claude');
    const got = texts(await waiting);
    expect(JSON.parse(got[0]!)).toMatchObject({ messages: 1 });
    expect(got[0]).toContain(waitTool);
    expect(got.slice(1)).toEqual(['hello from Claude']);
    expect(listening(h.paths, h.threadId)).toBe(false);
    expect(waitInputs(h.paths, h.threadId).consumed).toEqual([{ id: inputId, clientId: inputId }]);
    // A wait that saw a collaboration running ends when that collaboration does, instead of holding the chat until its time is up.
    const runId = randomUUID(), runs = new Database(join(h.stateDir, 'collaborations.sqlite'));
    try {
      runs.run("INSERT INTO desktop_runs VALUES(?,?,?,?,'active','{}',1,'{}','{}','[]',NULL,0,0,NULL,0,NULL,?,NULL)", [runId, 'claude:' + randomUUID(), randomUUID(), 'hash', Date.now()]);
      runs.run('INSERT INTO desktop_claims VALUES(?,?)', [h.threadId, runId]);
      const open = client.callTool({ name: waitTool, arguments: { maxMinutes: 1 }, _meta: meta });
      const seen = Date.now() + 10000;
      while (watchedRun(h.paths, h.threadId) !== runId && Date.now() < seen) await Bun.sleep(50);
      expect(watchedRun(h.paths, h.threadId)).toBe(runId);
      runs.run("UPDATE desktop_runs SET state='completed' WHERE id=?", [runId]);
      runs.run('DELETE FROM desktop_claims WHERE run_id=?', [runId]);
      const over = JSON.parse(texts(await open)[0]!);
      expect(over).toMatchObject({ messages: [], ended: { runId } });
      expect(over.next).toContain('stops listening');
      expect(watchedRun(h.paths, h.threadId)).toBeNull();
    } finally { runs.close(); }
  } finally {
    await client.close();
    h.close();
  }
  // Starting the receiver spawns two processes, which a loaded machine does not finish in the default five seconds.
}, 30000);
