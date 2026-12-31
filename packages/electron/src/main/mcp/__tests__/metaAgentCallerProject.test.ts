// @vitest-environment node
//
// Which project a meta-agent tool call acts for. A session of a project can run
// in a worktree of a clone inside that project: git on disk names the clone,
// the session's own database rows name the project, and the rows decide.
// Real git, SQLite, session store, token, loopback server and MetaAgentService.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const h = vi.hoisted(() => ({ db: null as any, queue: null as any }));
vi.mock('electron', async () => ({
  app: (await import('../../../../test-stubs/privateUserData')).testApp,
  ipcMain: { handle: () => {}, on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../database/initialize', () => ({ getDatabase: () => h.db }));
vi.mock('../../database/PGLiteDatabaseWorker', () => ({ database: { query: (...args: any[]) => h.db.query(...args) } }));
vi.mock('../../services/SettingsService', () => ({ getSettingsService: () => ({ get: (key: string) => (key.startsWith('agent.max') ? 500 : undefined) }) }));
vi.mock('../../services/session/broadcastSessionCreated', () => ({ broadcastSessionCreated: () => {} }));
vi.mock('../../services/RepositoryManager', () => ({ getQueuedPromptsStore: () => h.queue }));

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { McpConfigService } from '@nimbalyst/runtime/ai/server/services/McpConfigService';
import { generateMcpAuthToken, getMcpAuthToken, mintMcpToken } from '../mcpAuth';
import { shutdownHttpServer, startMcpHttpServer } from '../httpServer';
import { setMetaAgentToolFns } from '../metaAgentServer';
import { dispatchBrokerMethod } from '../../extensions/extensionBrokerDispatch';
import { GitWorktreeService } from '../../services/GitWorktreeService';
import { MetaAgentService } from '../../services/MetaAgentService';
import { createPGLiteQueuedPromptsStore } from '../../services/PGLiteQueuedPromptsStore';
import { resolveCallerWorkspaceId } from '../../utils/workspaceIdentity';
import { createNestedCloneFixture, git, type NestedCloneFixture } from './nestedCloneFixture';

let f: NestedCloneFixture;
let p: NestedCloneFixture['paths'];
let port = 0;
const notifications: any[] = [];
const answered: any[] = [];

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const send = (url: string, authorization: string, body: unknown, transport?: string) => fetch(url, {
  method: 'POST', body: JSON.stringify(body),
  headers: { Authorization: authorization, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...(transport ? { 'mcp-session-id': transport } : {}) },
});
/** One tool call over the real server: its text, or the refusal. */
async function call(authorization: string, claims: Record<string, string>, name: string, args: object): Promise<{ status: number; text: string; isError: boolean }> {
  const url = `http://127.0.0.1:${port}/mcp/host?${new URLSearchParams(claims)}`;
  const opened = await send(url, authorization, initialize);
  if (opened.status !== 200) return { status: opened.status, text: await opened.text(), isError: true };
  const body = await (await send(url, authorization, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, opened.headers.get('mcp-session-id')!)).text();
  const message = JSON.parse(/data: (.*)/.exec(body)?.[1] ?? body);
  return { status: 200, text: message.result?.content?.[0]?.text ?? message.error?.message ?? '', isError: !message.result || message.result.isError === true };
}
/** The token the app gives a session's agent, made by the code that makes it. */
async function agentToken(sessionId: string, workspacePath: string, sharedRegistration = false): Promise<string> {
  const config = await new McpConfigService({
    mcpServerPort: port, extensionDevServerPort: null, mintMcpToken, mcpConfigLoader: null, claudeSettingsEnvLoader: null, shellEnvironmentLoader: null,
  } as any).getMcpServersConfig({ sessionId, workspacePath, sharedRegistration });
  return (config.nimbalyst as any).headers.Authorization;
}
/** An agent of `sessionId` whose token and address name `folder`. */
const agent = (sessionId: string, folder: string, shared = false) => async (name: string, args: object) =>
  call(await agentToken(sessionId, folder, shared), { workspacePath: folder, sessionId }, name, args);
const ok = async (answer: Promise<{ text: string; isError: boolean }>) => {
  const { text, isError } = await answer;
  expect(isError, text).toBe(false);
  return JSON.parse(text);
};
const refused = async (answer: Promise<{ text: string; isError: boolean }>, why = /not found|does not belong/) => {
  const { text, isError } = await answer;
  expect(isError, text).toBe(true);
  expect(text).toMatch(why);
};
const listsOnlyTheClones = async (answer: Promise<{ text: string; isError: boolean }>) => {
  const ids = (await ok(answer)).map((w: any) => w.id);
  expect(ids).toContain('fix');
  for (const id of ['own', 'solo', 'group']) expect(ids).not.toContain(id);
};
const sessionRow = async (id: string) => (await f.rows('SELECT workspace_id, worktree_id, parent_session_id, created_by_session_id FROM ai_sessions WHERE id = $1', [id]))[0];
const counts = async () => JSON.stringify([
  (await f.rows('SELECT id FROM ai_sessions ORDER BY id')).length,
  (await f.rows('SELECT id FROM worktrees ORDER BY id')).length,
  git(p.X, 'worktree', 'list').split('\n').length, git(p.api, 'worktree', 'list').split('\n').length,
]);
const inputs = async (id: string) => (await AgentMessagesRepository.list(id)).map((m: any) => String(m.content));

beforeAll(async () => {
  f = await createNestedCloneFixture();
  p = f.paths;
  h.db = f.db;
  h.queue = createPGLiteQueuedPromptsStore(f.db, async () => {});
  const service = MetaAgentService.getInstance();
  service.setWorktreeProvisioner({
    // What createConfiguredWorktree does for a project with no group and no setup step.
    create: async ({ workspacePath, name }: { workspacePath: string; name: string }) => {
      const worktree = await new GitWorktreeService().createWorktree(workspacePath, { name });
      await f.worktrees.create(worktree as any);
      return { worktree };
    },
    waitForSetup: async () => 'finished',
  } as any);
  await service.start(
    { respondToInteractivePrompt: async (answer: any) => { answered.push(answer); return { success: true }; } } as any,
    async (options: any) => { notifications.push(options); return { shown: true } as any; },
  );
  generateMcpAuthToken();
  port = (await startMcpHttpServer(39796)).port;
}, 120_000);
afterAll(async () => {
  await MetaAgentService.getInstance().shutdown();
  await shutdownHttpServer();
  await f?.dispose();
});
beforeEach(() => { notifications.length = 0; answered.length = 0; });

describe('a session of the project in a worktree of the clone inside it', () => {
  it('PM-16 spawn_session starts a child of the project in the same worktree, whose own tools work too', async () => {
    const spawned = await ok(agent('x-solo', p.solo)('spawn_session', { prompt: 'go' }));
    expect(await sessionRow(spawned.sessionId)).toEqual({ workspace_id: p.X, worktree_id: 'solo', parent_session_id: 'x-solo', created_by_session_id: 'x-solo' });

    const child = agent(spawned.sessionId, p.solo);
    expect((await ok(child('get_session_status', { sessionId: 'x-root' }))).sessionId).toBe('x-root');
    expect((await ok(agent('x-solo', p.solo)('list_spawned_sessions', {}))).map((s: any) => s.sessionId)).toContain(spawned.sessionId);
  });

  it('PM-16 create_session files the new session under the project, in this worktree or in another of the project', async () => {
    const mine = agent('x-solo', p.solo);
    const plain = await ok(mine('create_session', { prompt: 'go' }));
    expect(await sessionRow(plain.sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: 'solo', created_by_session_id: 'x-solo' });
    const other = await ok(mine('create_session', { prompt: 'go', worktreeId: 'own' }));
    expect(await sessionRow(other.sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: 'own' });
  });

  it('PM-16 create_session with a new worktree makes it from the project, and nothing in the clone', async () => {
    const mine = agent('x-solo', p.solo);
    const cloneWorktrees = git(p.api, 'worktree', 'list');
    const answer = await mine('create_session', { prompt: 'go', useWorktree: true });
    expect(git(p.api, 'worktree', 'list')).toBe(cloneWorktrees);
    const fresh = await ok(Promise.resolve(answer));
    const [made] = await f.rows('SELECT workspace_id, path FROM worktrees WHERE id = $1', [fresh.worktreeId]);
    expect(made.workspace_id).toBe(p.X);
    expect(git(p.X, 'worktree', 'list')).toContain(made.path);
    expect(await sessionRow(fresh.sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: fresh.worktreeId });
  });

  it('PM-16 it reads, prompts and answers a session at the project root', async () => {
    const mine = agent('x-solo', p.solo);
    expect((await ok(mine('get_session_status', { sessionId: 'x-root' }))).title).toBe('title of x-root');
    expect((await ok(mine('get_session_result', { sessionId: 'x-root' }))).sessionId).toBe('x-root');
    expect((await ok(mine('list_queued_prompts', { sessionId: 'x-root' }))).count).toBe(0);
    await ok(mine('send_prompt', { sessionId: 'x-root', prompt: 'hello from solo' }));
    expect(await inputs('x-root')).toContain('hello from solo');
    await ok(mine('respond_to_prompt', { sessionId: 'x-root', promptId: 'q', promptType: 'permission_request', response: {} }));
    expect(answered).toMatchObject([{ sessionId: 'x-root', promptId: 'q' }]);
    await ok(mine('notify_user', { title: 'Done', body: 'All of it' }));
    expect(notifications).toMatchObject([{ sessionId: 'x-solo', workspacePath: p.X }]);
  });

  it('PM-16 list_worktrees lists the project\'s worktrees, not the clone\'s', async () => {
    const ids = (await ok(agent('x-solo', p.solo)('list_worktrees', {}))).map((w: any) => w.id);
    expect(ids).toEqual(expect.arrayContaining(['own', 'solo', 'group']));
    expect(ids).not.toContain('fix');
  });

  it('PM-16 a refused call leaves no session, no worktree and no row behind', async () => {
    const before = await counts();
    await refused(agent('x-solo', p.solo)('create_session', { prompt: 'go', worktreeId: 'archived' }), /archived/);
    await refused(agent('x-solo', p.solo)('spawn_session', { prompt: 'go', isolated: true, reporting: 'final' }), /isolated/);
    expect(await counts()).toBe(before);
  });

  it.each([
    ['the clone\'s folder in a worktree group', 'x-group-api', 'groupApi', 'group-api'],
    ['a worktree of a folder attached to the project', 'x-attached-tree', 'attachedTree', 'attached-tree'],
  ] as const)('PM-16 the same holds for %s', async (_label, sessionId, folder, worktreeId) => {
    const spawned = await ok(agent(sessionId, p[folder])('spawn_session', { prompt: 'go' }));
    expect(await sessionRow(spawned.sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: worktreeId, parent_session_id: sessionId });
  });

  it('PM-17 OpenCode, whose token names only the folder, reaches the project while only its sessions are in that worktree', async () => {
    const mine = agent('x-solo', p.solo, true);
    expect((await ok(mine('get_session_result', { sessionId: 'x-root' }))).sessionId).toBe('x-root');
    expect(await sessionRow((await ok(mine('spawn_session', { prompt: 'go' }))).sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: 'solo' });
  });

  it('PM-17 a CLI started from its terminal has the project in its token and works as before', async () => {
    const mine = agent('x-solo', p.X);
    expect((await ok(mine('get_session_result', { sessionId: 'x-root' }))).sessionId).toBe('x-root');
    expect(await sessionRow((await ok(mine('spawn_session', { prompt: 'go' }))).sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: 'solo' });
  });

  it('PM-17 an extension agent reaches the project through the broker', async () => {
    const { result } = await dispatchBrokerMethod(
      'toolExecutor', { name: 'spawn_session', sessionId: 'x-solo', workspacePath: p.solo, args: { prompt: 'go' } },
      { extensionId: 'e', moduleId: 'm', workspacePath: p.X } as any,
    ) as { result: string };
    expect(await sessionRow(JSON.parse(result).sessionId)).toMatchObject({ workspace_id: p.X, worktree_id: 'solo' });
  });

  it('PM-18 a project opened through a symlink keeps that spelling for the child', async () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nested-link-')), 'link');
    fs.symlinkSync(f.base, link);
    try {
      const project = path.join(link, 'X');
      const folder = path.join(link, 'X_worktrees/linked');
      git(p.api, 'worktree', 'add', '-q', '-b', 'linked', path.join(f.base, 'X_worktrees/linked'));
      await f.addWorktree('linked', folder, project);
      await f.addSession('x-linked', project, 'linked');
      const spawned = await ok(agent('x-linked', folder)('spawn_session', { prompt: 'go' }));
      expect(await sessionRow(spawned.sessionId)).toMatchObject({ workspace_id: project, worktree_id: 'linked' });
    } finally {
      fs.rmSync(path.dirname(link), { recursive: true, force: true });
    }
  });

  it('PM-19 it does not reach the sessions of the clone opened as its own project', async () => {
    const mine = agent('x-solo', p.solo);
    const before = await counts();
    for (const sessionId of ['api-root', 'api-fix']) {
      await refused(mine('get_session_status', { sessionId }));
      await refused(mine('get_session_result', { sessionId }));
      await refused(mine('list_queued_prompts', { sessionId }));
      await refused(mine('send_prompt', { sessionId, prompt: 'from the project' }));
      expect(await inputs(sessionId)).toEqual([]);
    }
    await refused(mine('create_session', { prompt: 'go', worktreeId: 'fix' }));
    expect(await counts()).toBe(before);
  });
});

describe('PM-20 an agent of the clone that gives the project\'s worktree as its address', () => {
  // The server accepts the address: on disk both folders are the same repository.
  const callers = [
    ['its worktree', 'api-fix', 'fix'], ['its root', 'api-root', 'api'],
  ] as const;
  for (const shared of [false, true]) for (const [label, sessionId, folder] of callers) {
    it(`gets nothing of the project, from ${label} with a ${shared ? 'project' : 'session'} token`, async () => {
      const token = await agentToken(sessionId, p[folder], shared);
      const before = await counts();
      const claims: Array<Record<string, string>> = [{ workspacePath: p.solo, sessionId }, { workspacePath: p.solo }];
      if (shared) claims.push({ workspacePath: p.solo, sessionId: 'nobody' });
      for (const claim of claims) {
        for (const target of ['x-root', 'x-solo']) {
          await refused(call(token, claim, 'get_session_status', { sessionId: target }));
          await refused(call(token, claim, 'get_session_result', { sessionId: target }));
          await refused(call(token, claim, 'list_queued_prompts', { sessionId: target }));
          await refused(call(token, claim, 'send_prompt', { sessionId: target, prompt: 'from the clone' }));
          await refused(call(token, claim, 'notify_user', { sessionId: target, title: 't', body: 'b' }));
          await refused(call(token, claim, 'respond_to_prompt', { sessionId: target, promptId: 'q', promptType: 'permission_request', response: {} }));
          expect(await inputs(target)).not.toContain('from the clone');
        }
        await refused(call(token, claim, 'create_session', { prompt: 'go', worktreeId: 'solo' }));
        expect(await ok(call(token, claim, 'list_spawned_sessions', {}))).toEqual([]);
        if (shared && claim.sessionId !== sessionId) await refused(call(token, claim, 'spawn_session', { prompt: 'go' }), /not found/);
        await listsOnlyTheClones(call(token, claim, 'list_worktrees', {}));
        expect((await ok(call(token, claim, 'get_session_status', { sessionId: 'api-root' }))).sessionId).toBe('api-root');
      }
      expect(await counts()).toBe(before);
      // Naming the project's session does not help either.
      expect((await call(token, { workspacePath: p.solo, sessionId: 'x-solo' }, 'get_session_status', { sessionId: 'x-root' })).status).toBe(403);
      expect(notifications).toEqual([]);
      expect(answered).toEqual([]);
      // What it does spawn is the clone's, in the caller's own folder.
      const spawned = await ok(call(token, claims[0], 'spawn_session', { prompt: 'go' }));
      expect(await sessionRow(spawned.sessionId)).toMatchObject({ workspace_id: p.api, worktree_id: sessionId === 'api-fix' ? 'fix' : null });
      await f.rows('DELETE FROM ai_sessions WHERE id = $1 RETURNING id', [spawned.sessionId]);
    });
  }
});

describe('PM-22 a session of the clone that was stored in the project\'s worktree', () => {
  const withMixedSession = async (archived: boolean, run: () => Promise<void>) => {
    await f.addSession('api-solo', p.api, 'solo');
    if (archived) await f.rows('UPDATE ai_sessions SET is_archived = 1 WHERE id = $1 RETURNING id', ['api-solo']);
    try { await run(); } finally { await f.rows('DELETE FROM ai_sessions WHERE id = $1 RETURNING id', ['api-solo']); }
  };

  it('PM-22a stays a session of the clone', () => withMixedSession(false, async () => {
    const mixed = agent('api-solo', p.solo);
    expect((await ok(mixed('get_session_status', { sessionId: 'api-root' }))).sessionId).toBe('api-root');
    for (const tool of ['get_session_status', 'get_session_result', 'list_queued_prompts']) await refused(mixed(tool, { sessionId: 'x-root' }));
    await refused(mixed('send_prompt', { sessionId: 'x-solo', prompt: 'from the mixed session' }));
    await listsOnlyTheClones(mixed('list_worktrees', {}));
  }));

  it.each([false, true])('PM-22b leaves a folder-only token in that worktree with the clone (the mixed session archived: %s)', (archived) => withMixedSession(archived, async () => {
    // Both sessions hold this token, byte for byte, so claiming the project's session proves nothing.
    expect(await agentToken('api-solo', p.solo, true)).toBe(await agentToken('x-solo', p.solo, true));
    const either = agent('x-solo', p.solo, true);
    for (const sessionId of ['x-root', 'x-solo']) {
      await refused(either('get_session_result', { sessionId }));
      await refused(either('send_prompt', { sessionId, prompt: 'from either' }));
      expect(await inputs(sessionId)).not.toContain('from either');
    }
  }));

  it('PM-22b does not affect the project\'s session when its token proves which session it is', () => withMixedSession(false, async () => {
    expect((await ok(agent('x-solo', p.solo)('get_session_result', { sessionId: 'x-root' }))).sessionId).toBe('x-root');
  }));
});

describe('PM-23 callers that keep the answer their folder gives', () => {
  const seen: string[] = [];
  beforeAll(async () => {
    const record = async (_session: string, workspace: string) => { seen.push(workspace); return '{}'; };
    setMetaAgentToolFns(Object.fromEntries(['listWorktrees', 'createSession', 'spawnSession', 'getSessionResult'].map((name) => [name, record])) as any);
    // `solo` and `own` opened as projects of their own: sessions with no worktree row.
    await f.addSession('solo-as-project', p.solo);
    await f.addSession('own-as-project', p.own);
    await f.addSession('attached-as-project', p.attached);
    await f.addSession('api-by-hand', p.api);
    await f.addSession('b-solo', p.B, 'solo');
  });

  it.each([
    ['a session at the project root', 'x-root', 'X', 'X'],
    ['a session in a worktree of the project', 'x-own', 'own', 'X'],
    ['a session in a worktree group', 'x-group', 'group', 'X'],
    ['a session in a clone\'s worktree that gives the project as its address', 'x-solo', 'X', 'X'],
    ['a session in a clone\'s worktree that gives the clone as its address', 'x-solo', 'api', 'api'],
    ['a session whose worktree row is archived', 'x-archived', 'archived', 'api'],
    ['the clone as its own project, at its root', 'api-root', 'api', 'api'],
    ['the clone as its own project, in its worktree', 'api-fix', 'fix', 'api'],
    ['an attached folder as its own project', 'attached-as-project', 'attached', 'attached'],
    ['the clone\'s worktree opened as a project', 'solo-as-project', 'solo', 'api'],
    ['the project\'s worktree opened as a project', 'own-as-project', 'own', 'X'],
    ['a worktree made with git by hand', 'api-by-hand', 'byHand', 'api'],
    ['a session of a third project that was stored in the clone\'s worktree', 'b-solo', 'solo', 'api'],
    ['a path with no calling session', '', 'solo', 'api'],
    ['a path with an unknown calling session', 'nobody', 'solo', 'api'],
  ] as const)('PM-23 %s', async (_label, sessionId, folder, project) => {
    expect(resolveCallerWorkspaceId(p[folder])).toBe(p[project]);
    // No calling session is the `nim` command line, which has the launch token.
    const caller = sessionId ? agent(sessionId, p[folder]) : (name: string, args: object) => call(`Bearer ${getMcpAuthToken()}`, { workspacePath: p[folder] }, name, args);
    for (const tool of ['spawn_session', 'create_session', 'get_session_result', 'list_worktrees']) {
      seen.length = 0;
      await ok(caller(tool, { prompt: 'go', sessionId: 'x-root' }));
      expect(seen, tool).toEqual([p[project]]);
    }
  });

  it('PM-23 a worktree of a project opened through a symlink, by either spelling', async () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nested-link-')), 'link');
    fs.symlinkSync(f.base, link);
    try {
      for (const [name, folder] of [['alias', path.join(link, 'X_worktrees/alias')], ['real', path.join(f.base, 'X_worktrees/real')]]) {
        git(p.X, 'worktree', 'add', '-q', '-b', name, folder);
        await f.addWorktree(name, folder, path.join(link, 'X'));
        await f.addSession(`x-${name}`, path.join(link, 'X'), name);
        const today = resolveCallerWorkspaceId(folder);
        expect(today).toBe(name === 'alias' ? path.join(link, 'X') : p.X);
        seen.length = 0;
        await ok(agent(`x-${name}`, folder)('spawn_session', { prompt: 'go' }));
        expect(seen, name).toEqual([today]);
      }
    } finally {
      fs.rmSync(path.dirname(link), { recursive: true, force: true });
    }
  });

  // A session token needs the caller's own row; a folder-only one also who else is in the worktree.
  it.each([['get', false], ['getMany', true]] as const)('PM-24 a failed lookup (%s) leaves the caller with the project its folder gives', async (method, shared) => {
    const failing = vi.spyOn(AISessionsRepository, method).mockRejectedValue(new Error('the database is not ready'));
    try {
      seen.length = 0;
      await ok(agent('x-solo', p.solo, shared)('spawn_session', { prompt: 'go' }));
      expect(seen).toEqual([p.api]);
    } finally { failing.mockRestore(); }
  });
});
