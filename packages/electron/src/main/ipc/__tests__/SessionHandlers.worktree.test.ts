// @vitest-environment node
//
// A project can hold a clone that is also opened as a project of its own. The
// Git panel of either offers every branch with its worktree, whichever of the
// two the worktree was made in, so `sessions:create` was asked for sessions of
// one project in a worktree of the other, and made them.
//
// Real: git, the folders, SQLite, the session store, the worktree store and the handler.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  db: null as any,
  userData: `${process.env.TMPDIR || '/tmp'}/session-worktree-userdata-${process.pid}`,
  query: null as null | ((sql: string, params?: unknown[]) => Promise<any>),
  recordUsage: vi.fn(),
  sendEvent: vi.fn(),
  sent: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, on: vi.fn(), getName: () => 'x', getVersion: () => '1' },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: h.sent } }] },
}));
vi.mock('../../utils/ipcRegistry', () => ({ safeHandle: (k: string, f: any) => h.handlers.set(k, f), safeOn: vi.fn(), removeHandler: vi.fn() }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: (sql: string, params?: unknown[]) => (h.query ?? ((s, p) => h.db.query(s, p)))(sql, params) } }));
vi.mock('../../services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ nextSessionOrdinal: () => 1, sendEvent: h.sendEvent }) } }));
vi.mock('../../services/FeatureUsageService', () => ({ FEATURES: { SESSION_CREATED: 'session_created' }, FeatureUsageService: { getInstance: () => ({ recordUsage: h.recordUsage }) } }));
// As in SessionHandlers.create.test.ts: not under test, and most of the app behind them.
vi.mock('../sessionPromptResponseHandler', () => ({ registerSessionPromptResponseHandler: vi.fn() }));
vi.mock('../../services/ai/remoteSessions', () => ({ remoteSessions: { get: vi.fn(), list: vi.fn() } }));
vi.mock('../../utils/gitUncommittedFiles', () => ({ getCachedUncommittedFiles: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server', async () => ({ SessionManager: (await import('@nimbalyst/runtime/ai/server/SessionManager')).SessionManager, ProviderFactory: { destroyProvider: vi.fn() } }));
vi.mock('@nimbalyst/runtime/ai/server/transcript', () => ({ TranscriptProjector: {} }));

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createPGLiteSessionStore } from '../../services/PGLiteSessionStore';
import { createWorktreeStore, type Worktree } from '../../services/WorktreeStore';
import { clearWorktreeIdentityCache, resolveNestedCloneWorktreeProject } from '../../utils/workspaceDetection';
import { registerSessionHandlers } from '../SessionHandlers';

const ARCHIVED = "This branch's worktree was archived.";
const NOT_RECORDED = "This branch's worktree is no longer recorded.";
const ofProject = (name: string) => `This branch is checked out in a worktree of the project ${name}. Open that project to work on it.`;

for (const key of Object.keys(process.env)) if (/^GIT_(?!CONFIG_)/.test(key)) delete process.env[key];
let base = '';
const at = (...segments: string[]) => path.join(base, ...segments);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });

/** A worktree of `repo` on disk, and its row for `project`. */
async function worktree(id: string, repo: string, folder: string, project: string, extra: Partial<Worktree> = {}): Promise<void> {
  git(repo, 'worktree', 'add', '-q', '-b', id, folder);
  await record(id, folder, project, extra);
}
const record = (id: string, folder: string, project: string, extra: Partial<Worktree> = {}) =>
  createWorktreeStore(h.db).create({ id, name: id, path: folder, branch: id, baseBranch: 'main', projectPath: project, createdAt: Date.now(), ...extra });

let next = 0;
const create = (workspaceId: string, worktreeId?: string, session: Record<string, unknown> = {}) =>
  h.handlers.get('sessions:create')!({}, {
    session: { id: `new-${++next}`, provider: 'claude-code', model: 'claude-code:opus', title: 'New Session', worktreeId, ...session },
    workspaceId,
    launchSource: 'worktree',
  });
const sessions = async () => (await h.db.query('SELECT id, workspace_id, worktree_id, parent_session_id, title, session_type, mode, agent_role FROM ai_sessions ORDER BY id')).rows;
const worktrees = async () => (await h.db.query('SELECT * FROM worktrees ORDER BY id')).rows;

/** Runs `attempt` and requires that it stored and reported nothing. */
async function refused(attempt: () => Promise<any>, reason: string, label?: string): Promise<void> {
  vi.clearAllMocks();
  const before = [await sessions(), await worktrees()];
  expect.soft(await attempt(), label).toEqual({ success: false, error: reason, refusal: reason });
  expect.soft([await sessions(), await worktrees()], label).toEqual(before);
  expect.soft(h.recordUsage, label).not.toHaveBeenCalled();
  expect.soft(h.sendEvent, label).not.toHaveBeenCalled();
  expect.soft(h.sent, label).not.toHaveBeenCalled();
}
async function created(workspaceId: string, worktreeId?: string, stored: string | null = worktreeId ?? null): Promise<void> {
  vi.clearAllMocks();
  const label = `${worktreeId} for ${workspaceId}`;
  const answer = await create(workspaceId, worktreeId);
  expect.soft(answer, label).toEqual({ success: true, id: `new-${next}` });
  expect.soft((await sessions()).find((row: { id: string }) => row.id === `new-${next}`), label).toEqual({
    id: `new-${next}`, workspace_id: workspaceId, worktree_id: stored, parent_session_id: null,
    title: 'New Session', session_type: 'session', mode: 'agent', agent_role: 'standard',
  });
  expect.soft(h.recordUsage.mock.calls, label).toEqual([['session_created']]);
  expect.soft(h.sendEvent, label).toHaveBeenCalledTimes(1);
}

let X = '', api = '', B = '';
beforeAll(async () => {
  base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-worktree-')));
  [X, api, B] = [at('X'), at('X', 'api'), at('B')];
  h.db = new SQLiteDatabase({ dbDir: at('db'), schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas'), sampleRate: 0 });
  await h.db.initialize();
  AISessionsRepository.setStore(createPGLiteSessionStore(h.db, async () => {}));

  for (const repo of [X, api, B]) {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  await worktree('own', X, at('X_worktrees', 'own'), X);
  // Made from X, in its clone: git names the clone, the row names X.
  await worktree('solo', api, at('X_worktrees', 'solo'), X);
  await worktree('pr', api, at('X_worktrees', 'pr-7'), X, { prNumber: 7 });
  await worktree('grp', X, at('X_worktrees', 'grp'), X, { groupId: 'grp' });
  await worktree('grp-api', api, at('X_worktrees', 'grp', 'api'), X, { groupId: 'grp' });
  // Made from the clone opened as its own project.
  await worktree('fix', api, at('X', 'api_worktrees', 'fix'), api);
  await worktree('arranged', api, at('X', 'api_worktrees', 'arranged'), api);
  await worktree('shelved', X, at('X_worktrees', 'shelved'), X);
  await createWorktreeStore(h.db).updateArchived('shelved', true);
  await record('slashed', at('X_worktrees', 'slashed'), `${X}/`);
  await registerSessionHandlers();
}, 60_000);
afterAll(async () => {
  await h.db?.close?.();
  fs.rmSync(base, { recursive: true, force: true });
  fs.rmSync(h.userData, { recursive: true, force: true });
});
beforeEach(() => {
  h.query = null;
});

describe('sessions:create in a worktree', () => {
  it('PM-1 refuses the clone a session in a worktree its project made, and stores nothing', async () => {
    await refused(() => create(api, 'solo'), ofProject('X'));
  });

  it('PM-2 refuses every other project that is not the one in the row', async () => {
    await refused(() => create(X, 'fix'), ofProject('api'), 'the project in the clone\'s own worktree');
    await refused(() => create(B, 'own'), ofProject('X'), 'an unrelated project');
    await refused(() => create(api, 'grp-api'), ofProject('X'), 'the clone in its folder of a group');
    await refused(() => create(api, 'slashed'), ofProject('X'), 'a project stored with a trailing slash');
  });

  it('PM-3 refuses an archived worktree, and one that has no row', async () => {
    await refused(() => create(X, 'shelved'), ARCHIVED, 'archived');
    await refused(() => create(X, 'gone'), NOT_RECORDED, 'no row');
    // Whose it is comes first: another project's archived worktree is not this one's to restore.
    await refused(() => create(api, 'shelved'), ofProject('X'), 'archived, of another project');
  });

  it('PM-5 creates the sessions that belong there, with the rows they had', async () => {
    for (const id of ['own', 'solo', 'pr', 'grp', 'grp-api']) await created(X, id);
    await created(api, 'fix');
    for (const project of [X, api, B]) await created(project);
    await created(X, '', null);
  });

  it('PM-6 takes another spelling of the same project, and stores the one it was given', async () => {
    const link = at('link-to-X');
    fs.symlinkSync(X, link);
    git(X, 'worktree', 'add', '-q', '-b', 'linked', at('X_worktrees', 'linked'));
    await record('linked', at('link-to-X_worktrees', 'linked'), link);

    await created(link, 'own');
    await created(X, 'linked');
    await created(X, 'slashed');
    await created(`${X}/`, 'own');
  });

  // An agent of the clone can move its own worktree so that the folders name X as its project.
  it('PM-7 goes by the row, whatever the folders suggest', async () => {
    const [folder, moved] = [at('X', 'api_worktrees', 'arranged'), at('X', 'api_worktrees', 'up_worktrees', 'arranged')];
    fs.symlinkSync(X, at('X', 'api_worktrees', 'up'));
    fs.mkdirSync(path.dirname(moved));
    git(api, 'worktree', 'move', folder, moved);
    fs.symlinkSync(moved, folder);
    clearWorktreeIdentityCache();
    expect(resolveNestedCloneWorktreeProject(folder)).toBe(X);

    await refused(() => create(X, 'arranged'), ofProject('api'));
    await created(api, 'arranged');
  });

  it('PM-8 stores nothing when it cannot tell whose the worktree is', async () => {
    vi.clearAllMocks();
    const before = await sessions();
    h.query = async (sql, params) => {
      if (/FROM worktrees/.test(sql)) throw new Error('disk I/O error');
      return h.db.query(sql, params);
    };
    expect(await create(X, 'own')).toEqual({ success: false, error: 'Error: disk I/O error' });
    expect(await sessions()).toEqual(before);
    expect(h.recordUsage).not.toHaveBeenCalled();
    await created(X);

    h.query = null;
    await refused(() => create('', 'own'), ofProject('X'), 'no project');
    await refused(() => create(undefined as unknown as string, 'own'), ofProject('X'), 'project left out');
    // Refusing is not remembered: the same session goes through once it can be checked.
    await created(X, 'own');
  });

  it('PM-9 does not attach another project\'s worktree to a session that exists', async () => {
    await create(api, undefined, { id: 'api-root' });
    await create(api, 'fix', { id: 'api-fix' });
    for (const id of ['api-root', 'api-fix']) {
      await refused(() => create(api, 'solo', { id }), ofProject('X'), id);
    }
    expect((await sessions()).filter((row: { id: string }) => row.id.startsWith('api-')).map((row: { worktree_id: string | null }) => row.worktree_id)).toEqual(['fix', null]);
    expect(await create(api, 'fix', { id: 'api-root' })).toEqual({ success: true, id: 'api-root' });
  });
});
