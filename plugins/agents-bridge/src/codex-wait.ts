// How the bridge reaches a Codex chat when the Codex app has no desktop IPC (the app dropped it in late 2026).
// Nothing outside the app can start a turn in a chat then, so the chat itself listens: it calls the wait tool,
// which returns what the bridge queued for it. What the IPC used to report (the chat's folder, whether it is
// working, its permission mode) is read from the record Codex keeps of each chat instead.
import { Database } from 'bun:sqlite';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { uuid } from './claude';
import { findCodexChatRollout } from './codex-rollout';
import type { Inputs } from './desktop-input';
import { stateFolder } from './names';

export type ThreadRuntime = { status: 'idle' | 'busy' | 'unknown'; mode: 'prompting' | 'bypass' | 'unknown' };
export type WaitPaths = { codexHome: string; stateDir: string };
export type Queued = { inputId: string; text: string };

/** The Codex home and bridge state folder that belong to an IPC socket path (<codexHome>/ipc/ipc.sock). */
export function waitPaths(ipcPath: string, stateDir?: string): WaitPaths {
  const codexHome = dirname(dirname(ipcPath));
  return { codexHome, stateDir: stateDir ?? join(codexHome, 'plugin-state', stateFolder) };
}

/** False only when nothing listens at the socket: the file is missing or refuses connections. */
export async function ipcAvailable(path: string) {
  try { lstatSync(path); } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
    return true;
  }
  return new Promise<boolean>(resolve => {
    const socket = net.createConnection(path);
    const done = (value: boolean) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => done(true), 2000);
    socket.once('connect', () => done(true));
    socket.once('error', error => done(!('code' in error && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT'))));
  });
}

function open(stateDir: string, threadId: string) {
  const path = join(stateDir, `${uuid.parse(threadId)}.sqlite`);
  if (!existsSync(path)) throw new Error('This Codex chat has no bridge state yet; it must call a bridge tool first');
  const db = new Database(path, { strict: true });
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS wait_queue (
      input_id TEXT PRIMARY KEY, text TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS wait_listener (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL, since INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wait_run (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), run_id TEXT NOT NULL
    );`);
  return db;
}

function use<T>(stateDir: string, threadId: string, run: (db: Database) => T): T {
  const db = open(stateDir, threadId);
  try { return run(db); } finally { db.close(); }
}

/** Leaves a message for the chat's next wait call. The same input id is queued once. */
export function enqueueWait(paths: WaitPaths, threadId: string, inputId: string, text: string) {
  uuid.parse(inputId);
  use(paths.stateDir, threadId, db => db.run('INSERT OR IGNORE INTO wait_queue VALUES (?,?,?,NULL)', [inputId, text, Date.now()]));
  return { status: 'queued' as const, turnId: null };
}

/** Takes everything queued, oldest first, and marks it as handed to the chat. */
export function claimWait(paths: WaitPaths, threadId: string): Queued[] {
  return use(paths.stateDir, threadId, db => db.transaction(() => {
    const rows = db.query<{ input_id: string; text: string }, []>('SELECT input_id,text FROM wait_queue WHERE claimed_at IS NULL ORDER BY created_at,rowid').all();
    if (rows.length) db.run('UPDATE wait_queue SET claimed_at=? WHERE claimed_at IS NULL', [Date.now()]);
    return rows.map(row => ({ inputId: row.input_id, text: row.text }));
  }).immediate());
}

export function pendingWait(paths: WaitPaths, threadId: string) {
  try { return use(paths.stateDir, threadId, db => db.query<{ n: number }, []>('SELECT count(*) n FROM wait_queue WHERE claimed_at IS NULL').get()!.n); }
  catch { return 0; }
}

/** The collaboration a wait of this chat last saw running, kept so a later wait can tell that it has ended. */
export function watchedRun(paths: WaitPaths, threadId: string, set?: string | null) {
  return use(paths.stateDir, threadId, db => {
    if (set === null) db.run('DELETE FROM wait_run');
    else if (set) db.run('INSERT INTO wait_run VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET run_id=excluded.run_id', [set]);
    return db.query<{ run_id: string }, []>('SELECT run_id FROM wait_run WHERE singleton=1').get()?.run_id ?? null;
  });
}

export function setListening(paths: WaitPaths, threadId: string, listening: boolean) {
  use(paths.stateDir, threadId, db => listening
    ? db.run('INSERT INTO wait_listener VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET pid=excluded.pid,since=excluded.since', [process.pid, Date.now()])
    : db.run('DELETE FROM wait_listener WHERE singleton=1 AND pid=?', [process.pid]));
}

/** Whether the chat is inside a wait call now, held by a process that is still alive. */
export function listening(paths: WaitPaths, threadId: string) {
  try {
    const row = use(paths.stateDir, threadId, db => db.query<{ pid: number }, []>('SELECT pid FROM wait_listener WHERE singleton=1').get());
    if (!row) return false;
    process.kill(row.pid, 0);
    return true;
  } catch { return false; }
}

const slice = (path: string, from: number, length: number) => {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size, start = from < 0 ? Math.max(0, size + from) : Math.min(from, size);
    const buffer = Buffer.alloc(Math.min(length, size - start));
    return { text: buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start)).toString('utf8'), whole: start === 0 && buffer.length === size };
  } finally { closeSync(fd); }
};
type Entry = { timestamp?: string; type?: string; payload?: Record<string, any> };
const entries = (text: string) => text.split('\n').flatMap(line => { try { return [JSON.parse(line) as Entry]; } catch { return []; } });

function mode(context: Record<string, any> | undefined): ThreadRuntime['mode'] {
  if (!context || typeof context.approval_policy === 'undefined') return 'unknown';
  if (context.approval_policy !== 'never') return 'prompting';
  const sandbox = context.sandbox_policy?.type, profile = context.permission_profile;
  if (sandbox === 'danger-full-access' || profile?.type === 'disabled' || profile?.file_system?.type === 'unrestricted') return 'bypass';
  return sandbox || profile ? 'prompting' : 'unknown';
}

type Record_ = { project: string; status: ThreadRuntime['status']; mode: ThreadRuntime['mode']; lastUserAt: number | null };
// The end of the record says what the chat is doing now; the start says where it began. A turn's settings are
// written once per turn, so a long turn can push them out of the part read first: then more of the file is read.
// What an earlier read of a record found stays true until a later line replaces it, so a process that polls
// reads the large part of a long record once.
const remembered = new Map<string, { status?: ThreadRuntime['status']; context?: Record<string, any> }>();
function record(codexHome: string, threadId: string): Record_ | null {
  const path = findCodexChatRollout(codexHome, uuid.parse(threadId), Date.now());
  if (!path) return null;
  const known = remembered.get(path);
  let status: ThreadRuntime['status'] | undefined, context: Record<string, any> | undefined, lastUserAt: number | null = null, whole = false;
  for (const length of known?.context ? [1 << 20] : [1 << 20, 1 << 26]) {
    const tail = slice(path, -length, length);
    whole = tail.whole;
    for (const entry of entries(tail.text).toReversed()) {
      const kind = entry.payload?.type;
      if (status === undefined && kind === 'task_started') status = 'busy';
      else if (status === undefined && (kind === 'task_complete' || kind === 'turn_aborted')) status = 'idle';
      if (!context && entry.type === 'turn_context') context = entry.payload;
      if (lastUserAt === null && kind === 'item_completed' && entry.payload?.item?.type === 'UserMessage') lastUserAt = Date.parse(entry.timestamp ?? '') || null;
      if (status !== undefined && context && lastUserAt !== null) break;
    }
    if ((status !== undefined && context) || whole) break;
  }
  status ??= known?.status;
  context ??= known?.context;
  remembered.set(path, { status, context });
  let project: unknown = context?.cwd;
  if (typeof project !== 'string') {
    const meta = entries(slice(path, 0, 1 << 19).text).find(entry => entry.type === 'session_meta')?.payload;
    if (meta?.id !== threadId) return null;
    project = meta.cwd;
  }
  if (typeof project !== 'string' || !project) return null;
  return { project, status: status ?? 'unknown', mode: mode(context), lastUserAt };
}

/** The chat's folder and state from Codex's own record. A chat inside a wait call counts as free to take a message. */
export function readThread(paths: WaitPaths, threadId: string) {
  const found = record(paths.codexHome, threadId);
  if (!found) throw new Error('Codex has no record of this chat yet');
  return { project: found.project, runtime: { status: listening(paths, threadId) ? 'idle' as const : found.status, mode: found.mode } };
}

/** Codex writes a new chat's record a moment after the chat starts, so the first read waits for it. */
export async function awaitThread(paths: WaitPaths, threadId: string, timeoutMs = 6000) {
  for (const deadline = Date.now() + timeoutMs; ;) {
    try { return readThread(paths, threadId); }
    catch (error) { if (Date.now() >= deadline) throw error; }
    await Bun.sleep(150);
  }
}

/** What the chat has taken from the queue, and whether the last thing it received was one of those or the person. */
export function waitInputs(paths: WaitPaths, threadId: string): Inputs {
  let claimed: { input_id: string; claimed_at: number }[];
  try {
    claimed = use(paths.stateDir, threadId, db => db.query<{ input_id: string; claimed_at: number }, []>(
      'SELECT input_id,claimed_at FROM wait_queue WHERE claimed_at IS NOT NULL ORDER BY claimed_at,rowid').all());
  } catch { return { latest: undefined, consumed: [] }; }
  const consumed = claimed.map(row => ({ id: row.input_id, clientId: row.input_id }));
  const found = record(paths.codexHome, threadId);
  if (!found) return { latest: undefined, consumed };
  const last = claimed.at(-1);
  return { latest: last && (found.lastUserAt === null || last.claimed_at >= found.lastUserAt) ? consumed.at(-1)! : null, consumed };
}

/** Stands in for the IPC stream: reports the chat's state as it changes, and that the chat is gone when its owner process is. */
export async function watchThread(paths: WaitPaths, threadId: string, onState: (state: ThreadRuntime) => void, onGone: () => void, ownerPid?: number) {
  let last = (await awaitThread(paths, threadId)).runtime;
  onState(last);
  const timer = setInterval(() => {
    if (ownerPid) { try { process.kill(ownerPid, 0); } catch { clearInterval(timer); onGone(); return; } }
    try {
      const next = readThread(paths, threadId).runtime;
      if (next.status !== last.status || next.mode !== last.mode) { last = next; onState(next); }
    } catch { /* The record is rewritten while Codex compacts it; the next tick reads it again. */ }
  }, 1000);
  return () => clearInterval(timer);
}
