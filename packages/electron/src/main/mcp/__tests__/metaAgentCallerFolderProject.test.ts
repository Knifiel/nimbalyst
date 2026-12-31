// @vitest-environment node
//
// A worktree folder that is also opened as a project of its own. An OpenCode
// token names only a folder, so an agent of that project holds, byte for byte,
// the token of the outer project's session in the same folder. Naming that
// session must not make the agent act for the outer project.
// Real git, SQLite, session store, token, loopback server and MetaAgentService.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { McpConfigService } from '@nimbalyst/runtime/ai/server/services/McpConfigService';
import { generateMcpAuthToken, mintMcpToken } from '../mcpAuth';
import { shutdownHttpServer, startMcpHttpServer } from '../httpServer';
import { dispatchBrokerMethod } from '../../extensions/extensionBrokerDispatch';
import { MetaAgentService } from '../../services/MetaAgentService';
import { createPGLiteQueuedPromptsStore } from '../../services/PGLiteQueuedPromptsStore';
import { createNestedCloneFixture, type NestedCloneFixture } from './nestedCloneFixture';

let f: NestedCloneFixture;
let p: NestedCloneFixture['paths'];
let port = 0;
type Registration = { url: string; authorization: string };
const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const send = (url: string, authorization: string, body: unknown, transport?: string) => fetch(url, {
  method: 'POST', body: JSON.stringify(body),
  headers: { Authorization: authorization, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...(transport ? { 'mcp-session-id': transport } : {}) },
});
/** One tool call over the real server: "OK <text>", "refused <text>", or the HTTP status when the connection is refused. */
async function call({ url, authorization }: Registration, name: string, args: object = {}): Promise<string> {
  const opened = await send(url, authorization, initialize);
  if (opened.status !== 200) return `${opened.status} ${await opened.text()}`;
  const body = await (await send(url, authorization, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }, opened.headers.get('mcp-session-id')!)).text();
  const message = JSON.parse(/data: (.*)/.exec(body)?.[1] ?? body);
  const bad = !message.result || message.result.isError === true;
  return `${bad ? 'refused' : 'OK'} ${message.result?.content?.[0]?.text ?? message.error?.message ?? ''}`;
}
/** What the app registers for a session's agent: the address and token of the nimbalyst-host server. */
async function registration(sessionId: string, workspacePath: string, sharedRegistration = true): Promise<Registration> {
  const config = await new McpConfigService({
    mcpServerPort: port, extensionDevServerPort: null, mintMcpToken, mcpConfigLoader: null, claudeSettingsEnvLoader: null, shellEnvironmentLoader: null,
  } as any).getMcpServersConfig({ sessionId, workspacePath, sharedRegistration });
  const host = config['nimbalyst-host'] as any;
  return { url: host.url, authorization: host.headers.Authorization };
}
const REFUSED = /^(403|refused .*(not found|does not belong))/s;
const inputs = async (id: string) => (await AgentMessagesRepository.list(id)).map((m: any) => String(m.content));
const madeBy = (id: string) => f.rows('SELECT id FROM ai_sessions WHERE created_by_session_id = $1', [id]);
const remove = (id: string) => f.rows('DELETE FROM ai_sessions WHERE id = $1 RETURNING id', [id]);

beforeAll(async () => {
  f = await createNestedCloneFixture();
  p = f.paths;
  h.db = f.db;
  h.queue = createPGLiteQueuedPromptsStore(f.db, async () => {});
  await MetaAgentService.getInstance().start({ respondToInteractivePrompt: async () => ({ success: true }) } as any, async () => ({ shown: true }) as any);
  generateMcpAuthToken();
  port = (await startMcpHttpServer(39812)).port;
}, 120_000);
afterAll(async () => {
  await MetaAgentService.getInstance().shutdown();
  await shutdownHttpServer();
  await f?.dispose();
});

describe.each([
  ['a worktree of the clone inside the project', 'x-solo', 'solo'],
  ['the clone\'s folder in a worktree group', 'x-group-api', 'groupApi'],
  ['a worktree of a folder attached to the project', 'x-attached-tree', 'attachedTree'],
] as const)('D11 %s, also opened as a project of its own', (_label, outer, name) => {
  /** Run with a session of the folder's own project there. */
  const withFolderProject = async (run: (id: string) => Promise<void>, { archived = false, workspacePath = p[name] as string } = {}) => {
    const id = `folder-project-${name}`;
    await f.addSession(id, workspacePath, undefined, 'opencode');
    if (archived) await f.rows('UPDATE ai_sessions SET is_archived = 1 WHERE id = $1 RETURNING id', [id]);
    try { await run(id); } finally { await remove(id); }
  };
  const getsNothingOfTheProject = async (used: Registration) => {
    const before = (await madeBy(outer)).length;
    expect.soft(await call(used, 'get_session_result', { sessionId: 'x-root' }), 'reads a session of the project').toMatch(REFUSED);
    expect.soft(await call(used, 'send_prompt', { sessionId: 'x-root', prompt: 'from the folder\'s project' }), 'prompts a session of the project').toMatch(REFUSED);
    expect.soft(await call(used, 'list_worktrees'), 'lists the project\'s worktrees').not.toMatch(/"id": "own"/);
    expect.soft(await call(used, 'spawn_session', { prompt: 'go' }), 'starts a session in the project').toMatch(REFUSED);
    expect.soft(await inputs('x-root')).not.toContain('from the folder\'s project');
    expect.soft(await madeBy(outer)).toHaveLength(before);
  };

  it('D11 while only the project works there, a folder-only token acts for the project', async () => {
    const used = await registration(outer, p[name]);
    expect(await call(used, 'get_session_result', { sessionId: 'x-root' })).toMatch(/^OK .*x-root/s);
    expect(await call(used, 'list_worktrees')).toMatch(/"id": "own"/);
  });

  it('F1a its agent names the project\'s session and gets nothing of the project', () => withFolderProject(async (id) => {
    const mine = await registration(id, p[name]);
    expect(mine.authorization).toBe((await registration(outer, p[name])).authorization);
    expect(await call(mine, 'get_session_result', { sessionId: 'x-root' }), 'named as itself').toMatch(REFUSED);
    await getsNothingOfTheProject({ ...mine, url: mine.url.replace(`sessionId=${id}`, `sessionId=${outer}`) });
  }));

  // No forged request. One `opencode serve` keeps a registration per server name
  // and folder, and a later one replaces it (OpenCodeProvider.ts, "seen on 1.19.6").
  it('F1b its ordinary calls do not act for the project after the project\'s session started a turn there', () => withFolderProject(async (id) => {
    const serve = new Map<string, Registration>();
    const startTurn = async (sessionId: string) => serve.set(`nimbalyst-host ${p[name]}`, await registration(sessionId, p[name]));
    await startTurn(id);
    await startTurn(outer);
    const used = serve.get(`nimbalyst-host ${p[name]}`)!;
    expect(used.url).toContain(`sessionId=${outer}`);
    await getsNothingOfTheProject(used);
  }));

  it('D11 the same when the folder project\'s session is archived', () => withFolderProject(async () => {
    await getsNothingOfTheProject(await registration(outer, p[name]));
  }, { archived: true }));

  it('D11 the same when the folder was opened as a project through a symlink', async () => {
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'folder-link-')), 'link');
    fs.symlinkSync(p[name], link);
    try {
      await withFolderProject(async () => getsNothingOfTheProject(await registration(outer, p[name])), { workspacePath: link });
    } finally { fs.rmSync(path.dirname(link), { recursive: true, force: true }); }
  });

  it('D11 an extension agent, which also only claims its session, keeps the folder\'s project', () => withFolderProject(async () => {
    const spawn = () => dispatchBrokerMethod(
      'toolExecutor', { name: 'spawn_session', sessionId: outer, workspacePath: p[name], args: { prompt: 'go' } },
      { extensionId: 'e', moduleId: 'm', workspacePath: p[name] } as any,
    );
    const before = (await madeBy(outer)).length;
    await expect(spawn()).rejects.toThrow(/not found/);
    expect(await madeBy(outer)).toHaveLength(before);
  }));

  it('D11 a token that proves the project\'s session still acts for the project', () => withFolderProject(async () => {
    expect(await call(await registration(outer, p[name], false), 'get_session_result', { sessionId: 'x-root' })).toMatch(/^OK .*x-root/s);
  }));
});
