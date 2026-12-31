// @vitest-environment node
//
// A Claude CLI session in a worktree, started from its terminal, runs with the
// project: the project's MCP servers, sessions and permission mode. When the
// app was restarted in between, the wakeup it scheduled starts the CLI again,
// and that has to give it the same.
// Real launcher, MCP config, permission service, scheduler, queue, AIService and
// SQLite. Only the `claude` program and its terminal are not real.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';

const scratchHome = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/claude-cli-wakeup-home-${process.pid}`;
  process.env.HOME = dir;
  delete process.env.CLAUDE_CONFIG_DIR;
  return dir;
});
const h = vi.hoisted(() => ({
  terminal: vi.fn(async (_id: string, _options: any) => {}),
  db: null as any, queue: null as any, wakeups: null as any,
}));
vi.mock('electron', async () => ({
  app: (await import('../../../../../test-stubs/privateUserData')).testApp,
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  Notification: { isSupported: () => false },
}));
vi.mock('../../../utils/ipcRegistry', () => ({
  safeHandle: () => {}, safeOn: () => {}, safeOnce: () => {}, removeHandler: () => {}, removeAllListeners: () => {}, isHandlerRegistered: () => false,
}));
vi.mock('../../../utils/logger', () => {
  const quiet = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
  return { logger: { main: quiet(), ai: quiet(), mcp: quiet() } };
});
vi.mock('../../../database/initialize', () => ({ getDatabase: () => h.db }));
vi.mock('../../../database/PGLiteDatabaseWorker', () => ({ database: { query: (...args: any[]) => h.db.query(...args) } }));
vi.mock('../../RepositoryManager', () => ({ getQueuedPromptsStore: () => h.queue, getSessionWakeupsStore: () => h.wakeups }));
vi.mock('../../SyncManager', () => ({ getSyncProvider: () => null, onSyncStatusChange: () => () => {} }));
// No terminal is running, as after a restart, and starting one is recorded.
vi.mock('../../TerminalSessionManager', () => ({
  getTerminalSessionManager: () => ({ isTerminalActive: () => false, getClaudeCliLiveTurnState: async () => null, createClaudeCliTerminal: h.terminal }),
}));
vi.mock('../claudeExecutableResolver', () => ({ resolveClaudeExecutablePath: () => '/usr/bin/true', isClaudeExecutableInstalled: () => true }));
vi.mock('../claudeCliObservationSingleton', () => ({ startClaudeCliProxyObservation: async () => null, fireClaudeCliTurnCompletion: () => {}, recordClaudeCliTurnBoundary: async () => {} }));
vi.mock('../claudeCliPermissionHookPath', () => ({ resolveClaudePermissionHookScriptPath: () => undefined }));
vi.mock('../../AgentWorkflowService', () => ({ getAgentWorkflowService: () => ({ getClaudeProviderPluginPaths: async () => [] }) }));
vi.mock('../../../window/EmptyWindow', () => ({ openProjectWindow: vi.fn() }));
// The project's window is the only one open.
vi.mock('../../../window/WindowManager', async () => {
  const { windows, windowStates } = await import('../../../window/windowState');
  const { matchWorkspaceWindow } = await import('../../../window/workspaceWindowMatch');
  const { isWorktreePath, resolveProjectPath, resolveProjectPathCandidates } = await import('../../../utils/workspaceDetection');
  return {
    isAppQuitting: () => false,
    getWindowId: () => null,
    windowStates,
    findWindowByWorkspace: (workspacePath: string) => {
      const match = matchWorkspaceWindow(
        [...windows.keys()].map((windowId) => ({ windowId, ...windowStates.get(windowId)! })) as any,
        workspacePath, { isWorktreePath, resolveProjectPath, resolveProjectPathCandidates },
      );
      return match ? windows.get(match.windowId) ?? null : null;
    },
  };
});

import { configureMcpServers } from '@nimbalyst/runtime/ai/server';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AIService } from '../AIService';
import { ClaudeCliLauncherConfig, ensureClaudeCliSession } from '../claudeCliLauncherSingleton';
import { MCPConfigService } from '../../MCPConfigService';
import { getPermissionService } from '../../PermissionService';
import { createPGLiteQueuedPromptsStore } from '../../PGLiteQueuedPromptsStore';
import { createPGLiteSessionWakeupsStore } from '../../PGLiteSessionWakeupsStore';
import { SessionWakeupScheduler } from '../../SessionWakeupScheduler';
import { createSessionWakeupExecutor } from '../../sessionWakeupExecutor';
import { dispatchSessionContextTool } from '../../../mcp/sessionContextServer';
import { windows, windowStates } from '../../../window/windowState';
import { createNestedCloneFixture, type NestedCloneFixture } from '../../../mcp/__tests__/nestedCloneFixture';

let f: NestedCloneFixture;
let p: NestedCloneFixture['paths'];
let service: any;
const scheduler = SessionWakeupScheduler.getInstance();

/** What the CLI was last started with: its folder, its MCP servers, the project its Nimbalyst tools act for, and whether it asks. */
const lastLaunch = () => {
  const { cwd, spawnConfig } = h.terminal.mock.calls.at(-1)![1];
  const args: string[] = spawnConfig.args;
  const file = args.map((arg) => /(\/[^"' ]*mcp[^"' ]*\.json)/.exec(arg)?.[1]).find(Boolean)!;
  const servers = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
  const url = new URL(servers['nimbalyst-host'].url);
  return { cwd, servers: Object.keys(servers), project: url.searchParams.get('workspacePath')!, skipsPermissions: args.includes('--dangerously-skip-permissions') };
};
const text = (answer: any) => answer.content[0].text as string;
/** Start the CLI as the terminal strip does (ClaudeCliTerminalStrip.tsx), which passes the project. */
async function startFromTerminal(sessionId: string) {
  expect(await ensureClaudeCliSession({ sessionId, workspacePath: p.X, cwd: p.X })).toMatchObject({ success: true });
  return lastLaunch();
}
/** Its agent schedules a wakeup, the app is restarted, and the wakeup comes due. */
async function wakeAfterRestart(sessionId: string, project: string) {
  const answer = await dispatchSessionContextTool('schedule_wakeup', { delaySeconds: 3600, prompt: 'wake up', reason: 'r' }, sessionId, project);
  await getSessionStateManager().endSession(sessionId);
  h.terminal.mockClear();
  await scheduler.runNow(JSON.parse(text(answer)).wakeupId);
  await vi.waitFor(() => expect(h.terminal).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  return lastLaunch();
}

beforeAll(async () => {
  f = await createNestedCloneFixture();
  p = f.paths;
  h.db = f.db;
  h.queue = createPGLiteQueuedPromptsStore(f.db, async () => {});
  h.wakeups = createPGLiteSessionWakeupsStore(f.db, async () => {});
  service = new AIService(AISessionsRepository.getStore() as any);

  fs.mkdirSync(scratchHome, { recursive: true });
  // What `claude mcp add team-db ...` writes in the project folder (local scope, the default).
  fs.writeFileSync(`${scratchHome}/.claude.json`, JSON.stringify({ mcpServers: {}, projects: { [p.X]: { mcpServers: { 'team-db': { command: 'node', args: ['db.js'] } } } } }));
  // A project .mcp.json that is not in git, so a worktree does not have it.
  fs.writeFileSync(`${p.X}/.mcp.json`, JSON.stringify({ mcpServers: { 'local-tools': { command: 'node', args: ['tools.js'] } } }));
  const config = new MCPConfigService();
  ClaudeCliLauncherConfig.setMcpConfigLoader(async (workspacePath?: string) => (await config.getMergedConfig(workspacePath)).mcpServers);
  configureMcpServers({ mcpServerPort: 45678, mintMcpToken: () => 'token' } as any);

  windows.set(1, { id: 1, isDestroyed: () => false, webContents: { workspacePath: p.X, mainFrame: {}, send: vi.fn() } } as any);
  windowStates.set(1, { mode: 'workspace', workspacePath: p.X, activeWorkspacePath: p.X } as any);
  scheduler.configure({
    store: h.wakeups, broadcastChanged: () => {},
    executor: createSessionWakeupExecutor({
      queueWakeupPrompt: (sessionId, prompt) => service.queueWakeupPrompt(sessionId, prompt),
      stopQueuedPrompt: async () => {},
      drive: (sessionId, workspacePath) => service.driveQueuedPrompts(sessionId, workspacePath, 'wakeup'),
    }),
  });
  await scheduler.start();
}, 120_000);
afterEach(async () => {
  service.queueDriveService?.dispose();
  service.queueDriveService = null;
  await vi.waitFor(() => expect(service.sessionsProcessingQueue.size).toBe(0));
});
afterAll(async () => {
  scheduler.stop();
  windows.clear();
  windowStates.clear();
  await f?.dispose();
  fs.rmSync(scratchHome, { recursive: true, force: true });
});

describe('W-1 a CLI session started from its terminal and woken by its own schedule_wakeup', () => {
  it.each(['own', 'solo'] as const)('W-1 starts again with the project it was started with, from the worktree %s', async (worktree) => {
    const sessionId = `x-cli-${worktree}`;
    await f.addSession(sessionId, p.X, worktree, 'claude-code-cli');
    const before = await startFromTerminal(sessionId);
    expect(before).toMatchObject({ cwd: p[worktree], project: p.X, servers: expect.arrayContaining(['team-db', 'local-tools']) });

    const after = await wakeAfterRestart(sessionId, before.project);
    expect.soft(after).toEqual(before);
    expect.soft(text(await dispatchSessionContextTool('list_recent_sessions', {}, sessionId, after.project))).toContain('title of x-root');
  });

  // In a worktree of the clone the project and the clone can have different modes.
  it.each([['ask', 'bypass-all'], ['bypass-all', 'ask']] as const)('W-1 keeps the permission mode it was started with (project %s, clone %s)', async (projectMode, cloneMode) => {
    getPermissionService().setPermissionMode(p.X, projectMode);
    getPermissionService().setPermissionMode(p.api, cloneMode);
    const sessionId = `x-solo-cli-${projectMode}`;
    await f.addSession(sessionId, p.X, 'solo', 'claude-code-cli');
    const before = await startFromTerminal(sessionId);
    expect(before.skipsPermissions).toBe(projectMode === 'bypass-all');
    expect((await wakeAfterRestart(sessionId, before.project)).skipsPermissions).toBe(before.skipsPermissions);
  });
});
