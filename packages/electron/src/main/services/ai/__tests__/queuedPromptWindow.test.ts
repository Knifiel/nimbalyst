// @vitest-environment node
//
// Which window a session's queued prompt, wakeup or resume goes to: the one of
// the project in the session's own row. The folder the prompt runs in cannot
// decide. A worktree of a clone inside the project is the clone's on disk, and
// the clone may be open in a window of its own.
// Real git, SQLite, stores, queue, AIService, window matching and MetaAgentService.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';

const h = vi.hoisted(() => ({
  db: null as any, queue: null as any, wakeups: null as any,
  openProjectWindow: vi.fn(), ensureCli: vi.fn(async (_input: any) => ({ success: true })),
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
vi.mock('../../TerminalSessionManager', () => ({
  getTerminalSessionManager: () => ({ isTerminalActive: () => false, getClaudeCliLiveTurnState: async () => null }),
}));
vi.mock('../claudeCliLauncherSingleton', () => ({ ensureClaudeCliSession: h.ensureCli, ClaudeCliLauncherConfig: {} }));
vi.mock('../../../window/EmptyWindow', () => ({ openProjectWindow: h.openProjectWindow }));
// The real lookup without the rest of WindowManager: its candidates are the
// open windows, its matching and path resolvers are the ones it uses.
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

import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { beginCommitProposalCall } from '@nimbalyst/runtime/ai/server/commitProposalInFlight';
import { getSessionStateManager } from '@nimbalyst/runtime/ai/server/SessionStateManager';
import { AIService } from '../AIService';
import { HELD_REPORT_DRIVE_DELAY_MS, type DriveReason } from '../QueueDriveService';
import { configureUsageLimitAutoResume, scheduleUsageLimitResume } from '../usageLimitAutoResume';
import { MetaAgentService } from '../../MetaAgentService';
import { createPGLiteQueuedPromptsStore } from '../../PGLiteQueuedPromptsStore';
import { createPGLiteSessionWakeupsStore } from '../../PGLiteSessionWakeupsStore';
import { SessionWakeupScheduler } from '../../SessionWakeupScheduler';
import { createSessionWakeup } from '../../sessionWakeupCreation';
import { createSessionWakeupExecutor } from '../../sessionWakeupExecutor';
import { dispatchSessionContextTool } from '../../../mcp/sessionContextServer';
import { windows, windowStates } from '../../../window/windowState';
import { notifyWorkspaceWindowAvailable } from '../../../window/workspaceWindowAvailability';
import { clearWorktreeIdentityCache, resolveProjectPathCandidates } from '../../../utils/workspaceDetection';
import { createNestedCloneFixture, git, type NestedCloneFixture } from '../../../mcp/__tests__/nestedCloneFixture';

let f: NestedCloneFixture;
let p: NestedCloneFixture['paths'];
let service: any;
let meta: any;
let nextWindow = 1;
/** What reached the run: the window, the session, the folder and the prompt. */
const sent: Array<{ window: string; sessionId: string; folder: string; prompt: string }> = [];
let onSend: ((prompt: string) => void | Promise<void>) | null = null;

/** Open a window on a project; returns how to close it. */
function open(workspacePath: string): () => void {
  const id = nextWindow++;
  let destroyed = false;
  const window: any = {
    id, isDestroyed: () => destroyed,
    webContents: { workspacePath, mainFrame: {}, send: vi.fn(), once: (_event: string, done: () => void) => done() },
  };
  windows.set(id, window);
  windowStates.set(id, { mode: 'workspace', workspacePath, activeWorkspacePath: workspacePath } as any);
  notifyWorkspaceWindowAvailable(workspacePath);
  return () => { destroyed = true; windows.delete(id); windowStates.delete(id); };
}
const queued = async (sessionId: string, prompt: string) => (await service.queuePromptForSession(sessionId, prompt)).id as string;
const reached = (count = 1) => vi.waitFor(() => expect(sent).toHaveLength(count), { timeout: 5_000 });
/** Long enough for a wrong dispatch to show. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
const status = async (id: string) => (await h.queue.get(id))?.status;
const own = (sessionId: string) => ({ 'x-solo': p.solo, 'x-own': p.own, 'api-fix': p.fix, 'api-solo': p.solo })[sessionId]!;

beforeAll(async () => {
  f = await createNestedCloneFixture();
  p = f.paths;
  h.db = f.db;
  h.queue = createPGLiteQueuedPromptsStore(f.db, async () => {});
  h.wakeups = createPGLiteSessionWakeupsStore(f.db, async () => {});
  service = new AIService(AISessionsRepository.getStore() as any);
  meta = MetaAgentService.getInstance();
  await meta.start(service, async () => ({}));
  // Under vitest the service skips the queue, and then nothing here is tested.
  meta.shouldBypassChildAgentExecutionForTests = () => false;
}, 120_000);
afterAll(async () => {
  await meta?.shutdown();
  await f?.dispose();
});
beforeEach(() => {
  sent.length = 0;
  onSend = null;
  h.openProjectWindow.mockReset().mockImplementation((workspacePath: string) => { open(workspacePath); return { window: [...windows.values()].at(-1) }; });
  h.ensureCli.mockClear();
  service.sendMessageHandler = async (event: any, prompt: string, _context: any, sessionId: string, folder: string) => {
    sent.push({ window: event.sender.workspacePath, sessionId, folder, prompt });
    await onSend?.(prompt);
    return { content: 'ok' };
  };
});
afterEach(async () => {
  service.queueDriveService?.dispose();
  service.queueDriveService = null;
  windows.clear();
  windowStates.clear();
  await f.rows("UPDATE queued_prompts SET status = 'failed' WHERE status IN ('pending', 'executing') RETURNING id");
  await vi.waitFor(() => expect(service.sessionsProcessingQueue.size).toBe(0));
});

describe('PM-25 a prompt for a session in the clone\'s worktree goes to the project\'s window at the first try', () => {
  it('PM-25 whatever asks for the queue to be driven', async () => {
    open(p.X);
    const reasons: DriveReason[] = ['meta-agent', 'send-now', 'held-report', 'session-idle', 'fifo-continuation', 'mobile-control', 'renderer-trigger', 'wakeup', 'agent-wake', 'project-ask', 'drain-follow-up'];
    for (const [index, reason] of reasons.entries()) {
      await queued('x-solo', `for ${reason}`);
      expect(await service.driveQueuedPrompts('x-solo', p.solo, reason), reason).toMatchObject({ kind: 'dispatched' });
      await reached(index + 1);
      expect(sent.at(-1)).toMatchObject({ window: p.X, sessionId: 'x-solo', prompt: `for ${reason}` });
      await vi.waitFor(() => expect(service.sessionsProcessingQueue.has('x-solo')).toBe(false));
    }
  });

  it('PM-25 a spawned session, and one that waited for its worktree setup', async () => {
    open(p.X);
    const spawned = JSON.parse(await meta.spawnSession('x-solo', p.X, { prompt: 'build it' }));
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, sessionId: spawned.sessionId, folder: p.solo });
    await meta.startAfterWorktreeSetup.call(
      Object.assign(Object.create(meta), { worktreeProvisioner: { waitForSetup: async () => 'finished' } }),
      { sessionId: 'x-solo', setupTerminalId: 't', prompt: 'after the setup', promptProvenance: { actor: 'agent' }, workspacePath: p.solo },
    );
    await reached(2);
    expect(sent[1]).toMatchObject({ window: p.X, sessionId: 'x-solo', folder: p.solo });
  });

  it('PM-25 send_prompt, and send_prompt that interrupts', async () => {
    open(p.X);
    await meta.sendPromptToSession('x-root', 'x-solo', p.X, 'please look');
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, folder: p.solo });
    await vi.waitFor(() => expect(service.sessionsProcessingQueue.has('x-solo')).toBe(false));

    await f.rows("UPDATE ai_sessions SET status = 'running' WHERE id = 'x-solo' RETURNING id");
    const interrupt = vi.spyOn(service, 'interruptCurrentTurn').mockResolvedValue({ success: true, method: 'interrupt' });
    try {
      const answer = JSON.parse(await meta.sendPromptToSession('x-root', 'x-solo', p.X, 'stop and look', true));
      expect(answer).toMatchObject({ interrupted: true, driveOutcome: 'dispatched' });
      await reached(2);
      expect(sent[1]).toMatchObject({ window: p.X, folder: p.solo });
    } finally {
      interrupt.mockRestore();
      await f.rows("UPDATE ai_sessions SET status = 'idle' WHERE id = 'x-solo' RETURNING id");
    }
  });

  it('PM-25 a held report, once its delay is over', async () => {
    open(p.X);
    await queued('x-solo', 'a report');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(service.requestDeferredReportDrive('x-solo', p.solo)).toMatchObject({ scheduled: true });
      vi.advanceTimersByTime(HELD_REPORT_DRIVE_DELAY_MS);
    } finally { vi.useRealTimers(); }
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, folder: p.solo });
  });

  it('PM-25 the next prompt in the queue, also when the window was replaced during the turn', async () => {
    let close = open(p.X);
    open(p.api);
    onSend = (prompt) => { if (prompt === '/first') { close(); close = open(p.X); } };
    await queued('x-solo', '/first');
    await queued('x-solo', '/second');
    await service.driveQueuedPrompts('x-solo', p.solo, 'meta-agent');
    await reached(2);
    expect(sent.map((s) => [s.window, s.folder, s.prompt])).toEqual([[p.X, p.solo, '/first'], [p.X, p.solo, '/second']]);
  });

  it('PM-25 a dispatch whose own window is gone', async () => {
    open(p.X);
    open(p.api);
    await queued('x-solo', 'after the turn');
    expect(await service.tryDispatchNextQueuedPrompt('x-solo', p.solo, null, 'completion-handler queue')).toBe(true);
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, folder: p.solo });
  });

  it('PM-25 a send-now that waited for a commit', async () => {
    open(p.X);
    open(p.api);
    const committed = beginCommitProposalCall('x-solo');
    await queued('x-solo', 'after the commit');
    expect(await service.interruptCurrentTurn('x-solo')).toMatchObject({ deferred: 'commit-in-flight' });
    expect(sent).toEqual([]);
    committed();
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, folder: p.solo });
  });
});

describe('PM-26 to PM-28 the clone open in a window of its own', () => {
  it('PM-26 the clone\'s window gets nothing', async () => {
    open(p.api);
    open(p.X);
    await queued('x-solo', 'for the project');
    await service.driveQueuedPrompts('x-solo', p.solo, 'meta-agent');
    await reached();
    expect(sent[0].window).toBe(p.X);
  });

  it('PM-27 with the project closed the prompt waits, and is delivered once when the project opens', async () => {
    open(p.api);
    const id = await queued('x-solo', 'later');
    expect(await service.driveQueuedPrompts('x-solo', p.solo, 'meta-agent')).toEqual({ kind: 'deferred', reason: 'no-window' });
    expect(await status(id)).toBe('pending');
    const dispatch = vi.spyOn(service, 'tryDispatchNextQueuedPrompt');
    try {
      open(p.X);
      await reached();
      // Delivered by the window opening, not by the retry timer.
      expect(dispatch.mock.calls.map((args) => args[3])).toEqual(['queue-drive:window-available']);
    } finally { dispatch.mockRestore(); }
    await settled();
    expect(sent).toEqual([expect.objectContaining({ window: p.X, sessionId: 'x-solo', folder: p.solo })]);
    expect(await status(id)).toBe('completed');
  });

  it('PM-27 with nothing open, a prompt sent with interrupt opens the project, never the worktree', async () => {
    await queued('x-solo', 'now');
    expect(await service.driveQueuedPrompts('x-solo', p.solo, 'send-now')).toMatchObject({ kind: 'dispatched' });
    await reached();
    expect(h.openProjectWindow.mock.calls.map(([workspacePath]) => workspacePath)).toEqual([p.X]);
    expect(sent[0]).toMatchObject({ window: p.X, folder: p.solo });
  });

  it('PM-28 a session of the clone stored in the project\'s worktree stays with the clone', async () => {
    await f.addSession('api-solo', p.api, 'solo');
    try {
      open(p.X);
      const id = await queued('api-solo', 'mixed');
      expect(await service.driveQueuedPrompts('api-solo', p.solo, 'meta-agent')).toEqual({ kind: 'deferred', reason: 'no-window' });
      open(p.api);
      await reached();
      expect(sent).toEqual([expect.objectContaining({ window: p.api, sessionId: 'api-solo', folder: p.solo })]);
      await vi.waitFor(async () => expect(await status(id)).toBe('completed'));
    } finally { await f.rows("DELETE FROM ai_sessions WHERE id = 'api-solo' RETURNING id"); }
  });

  it('PM-28 the clone\'s worktree rearranged to look like the project\'s does not move its prompt', async () => {
    open(p.X);
    open(p.api);
    for (const target of [p.own, p.X]) {
      fs.renameSync(p.fix, `${p.fix}.away`);
      fs.symlinkSync(target, p.fix);
      clearWorktreeIdentityCache();
      try {
        sent.length = 0;
        await queued('api-fix', `through ${target}`);
        await service.driveQueuedPrompts('api-fix', p.fix, 'meta-agent');
        await reached();
        expect(sent[0]).toMatchObject({ window: p.api, sessionId: 'api-fix' });
        await vi.waitFor(() => expect(service.sessionsProcessingQueue.has('api-fix')).toBe(false));
      } finally {
        fs.unlinkSync(p.fix);
        fs.renameSync(`${p.fix}.away`, p.fix);
        clearWorktreeIdentityCache();
      }
    }
  });
});

describe('PM-29 the folder handed to the run is the one the caller gave', () => {
  it.each(['x-solo', 'x-own', 'api-fix'])('PM-29 for %s', async (sessionId) => {
    open(p.X);
    open(p.api);
    await queued(sessionId, 'go');
    await service.driveQueuedPrompts(sessionId, own(sessionId), 'meta-agent');
    await reached();
    expect(sent[0].folder).toBe(own(sessionId));
  });

  it('PM-29 for a CLI session, which starts in the worktree with the worktree in its token', async () => {
    await f.addSession('x-cli', p.X, 'solo', 'claude-code-cli');
    open(p.X);
    open(p.api);
    await queued('x-cli', 'go');
    expect(await service.driveQueuedPrompts('x-cli', p.solo, 'meta-agent')).toMatchObject({ kind: 'dispatched' });
    expect(h.ensureCli.mock.calls[0][0]).toMatchObject({ sessionId: 'x-cli', workspacePath: p.solo, cwd: p.solo });
  });
});

describe('PM-30 wakeups and usage-limit resumes', () => {
  const scheduler = SessionWakeupScheduler.getInstance();
  beforeEach(async () => {
    scheduler.stop();
    scheduler.configure({
      store: h.wakeups, broadcastChanged: () => {},
      executor: createSessionWakeupExecutor({
        queueWakeupPrompt: (sessionId, prompt) => service.queueWakeupPrompt(sessionId, prompt),
        stopQueuedPrompt: async () => {},
        drive: (sessionId, workspacePath) => service.driveQueuedPrompts(sessionId, workspacePath, 'wakeup'),
      }),
    });
    await scheduler.start();
  });
  afterEach(() => scheduler.stop());

  const viaTool = async (sessionId: string, folder: string) => {
    const answer = await dispatchSessionContextTool('schedule_wakeup', { delaySeconds: 3600, prompt: 'wake up', reason: 'r' }, sessionId, folder);
    return JSON.parse((answer.content[0] as any).text).wakeupId as string;
  };
  const viaUsageLimit = async (sessionId: string, folder: string) => {
    await scheduleUsageLimitResume({ sessionId, workspacePath: folder, resetsAtMs: Date.now() + 3_600_000 }, {
      store: h.wakeups, isEnabled: () => true, setEnabled: () => {}, cancel: async () => {}, now: () => Date.now(),
      create: (request) => createSessionWakeup(h.wakeups, request),
    });
    return (await h.wakeups.listActiveForSession(sessionId))[0].id as string;
  };
  const wakeup = async (id: string) => h.wakeups.get(id);

  it.each([['schedule_wakeup', viaTool], ['a usage-limit resume of a queued turn', viaUsageLimit]] as const)('PM-30 %s is stored for the project and fires in its window', async (_label, schedule) => {
    open(p.X);
    open(p.api);
    const id = await schedule('x-solo', p.solo);
    expect((await wakeup(id)).workspaceId).toBe(p.X);
    await scheduler.runNow(id);
    await reached();
    expect(sent[0]).toMatchObject({ window: p.X, sessionId: 'x-solo' });
    await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('fired'));
  });

  it.each([
    ['schedule_wakeup', viaTool, 'x-solo'], ['a usage-limit resume of a queued turn', viaUsageLimit, 'x-solo'],
    ['schedule_wakeup in a worktree of the project itself', viaTool, 'x-own'],
  ] as const)('PM-30 %s waits for the project and fires once when it opens', async (_label, schedule, sessionId) => {
    open(p.api);
    const id = await schedule(sessionId, own(sessionId));
    await scheduler.runNow(id);
    await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('waiting_for_workspace'));
    await scheduler.onWorkspaceOpened(p.api);
    expect(sent).toEqual([]);
    open(p.X);
    await scheduler.onWorkspaceOpened(p.X);
    await reached();
    await scheduler.onWorkspaceOpened(p.X);
    await settled();
    expect(sent).toEqual([expect.objectContaining({ window: p.X, sessionId })]);
    expect((await wakeup(id)).status).toBe('fired');
  });

  it('PM-30 a session of the clone stored in the project\'s worktree is woken in the clone\'s window', async () => {
    await f.addSession('api-solo', p.api, 'solo');
    try {
      open(p.X);
      open(p.api);
      const id = await viaTool('api-solo', p.solo);
      expect((await wakeup(id)).workspaceId).toBe(p.api);
      await scheduler.runNow(id);
      await reached();
      expect(sent[0]).toMatchObject({ window: p.api, sessionId: 'api-solo' });
      await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('fired'));
    } finally { await f.rows("DELETE FROM ai_sessions WHERE id = 'api-solo' RETURNING id"); }
  });

  it.each([
    ['a wakeup', viaTool, 'gone-wakeup'], ['a usage-limit resume of a queued turn', viaUsageLimit, 'gone-resume'],
  ] as const)('PM-31 %s for a worktree folder that was deleted runs nowhere, and its prompt names the folder', async (_label, schedule, name) => {
    const folder = `${f.base}/X_worktrees/${name}`;
    git(p.api, 'worktree', 'add', '-q', '-b', name, folder);
    await f.addWorktree(name, folder, p.X);
    await f.addSession(`x-${name}`, p.X, name);
    open(p.X);
    const id = await schedule(`x-${name}`, folder);
    fs.rmSync(folder, { recursive: true });
    await scheduler.runNow(id);
    await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('waiting_for_workspace'));
    const [row] = await h.queue.listForSession(`x-${name}`, { includeCompleted: true });
    expect(row).toMatchObject({ status: 'failed', errorMessage: `Project folder is no longer available at ${folder}` });
    await settled();
    expect(sent).toEqual([]);
    expect((await scheduler.cancel(id))?.status).toBe('cancelled');
  });

  it('PM-29 a wakeup an agent scheduled runs in the folder the agent scheduled it from', async () => {
    open(p.X);
    open(p.api);
    for (const [index, sessionId] of ['x-solo', 'x-own'].entries()) {
      await scheduler.runNow(await viaTool(sessionId, own(sessionId)));
      await reached(index + 1);
      expect(sent[index]).toMatchObject({ sessionId, folder: own(sessionId) });
    }
  });

  // Started from its terminal, a CLI gives its tools the project; started by the queue, its worktree.
  it.each([
    ['its terminal', 'own', 'X'], ['its terminal', 'solo', 'X'], ['the queue', 'own', 'own'], ['the queue', 'solo', 'solo'],
  ] as const)('PM-29 a wakeup of a CLI session started from %s in %s starts it with the path the agent scheduled it from', async (_label, worktree, from) => {
    const sessionId = `x-cli-wakeup-${worktree}-${from}`;
    await f.addSession(sessionId, p.X, worktree, 'claude-code-cli');
    open(p.X);
    open(p.api);
    const id = await viaTool(sessionId, p[from]);
    await scheduler.runNow(id);
    await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('fired'));
    expect(h.ensureCli.mock.calls.map(([input]) => input)).toEqual([expect.objectContaining({ sessionId, workspacePath: p[from], cwd: p[worktree] })]);
  });

  it.each([
    ['the person sent from the window', 'x-solo', 'X'], ['the person sent from the window', 'x-own', 'X'],
    ['the queue sent', 'x-solo', 'solo'], ['the queue sent', 'x-own', 'own'],
  ] as const)('PM-29 a usage-limit resume of a turn %s (%s) runs with the path of that turn', async (_label, sessionId, from) => {
    open(p.X);
    open(p.api);
    await scheduler.runNow(await viaUsageLimit(sessionId, p[from]));
    await reached();
    expect(sent[0]).toMatchObject({ sessionId, folder: p[from] });
  });

  describe('a wakeup stored before its run path was', () => {
    /** The row as it was written then: one path, the one it was scheduled from. */
    const stored = async (sessionId: string, workspacePath: string) => {
      const id = `before-${sessionId}-${Math.random()}`;
      await f.rows(`INSERT INTO ai_session_wakeups (id, session_id, workspace_id, prompt, fire_at) VALUES ($1, $2, $3, 'wake up', $4) RETURNING id`, [id, sessionId, workspacePath, new Date(Date.now() + 3_600_000)]);
      return id;
    };

    it.each([['x-root', 'X'], ['x-own', 'own'], ['x-own', 'X']] as const)('W-1 of %s, scheduled from %s, runs with that path', async (sessionId, from) => {
      open(p.X);
      const id = await stored(sessionId, p[from]);
      await scheduler.runNow(id);
      await reached();
      expect(sent[0]).toMatchObject({ window: p.X, sessionId, folder: p[from] });
      await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('fired'));
    });

    it('W-1 waits for a window of the path in its row', async () => {
      const id = await stored('x-own', p.own);
      await scheduler.runNow(id);
      await vi.waitFor(async () => expect((await wakeup(id)).status).toBe('waiting_for_workspace'));
      open(p.X);
      await scheduler.onWorkspaceOpened(p.X);
      await settled();
      expect(sent).toEqual([]);
      await scheduler.runNow(id);
      await reached();
      expect(sent).toEqual([expect.objectContaining({ window: p.X, sessionId: 'x-own', folder: p.own })]);
    });
  });
});

describe('PM-31 a worktree folder that was deleted by hand', () => {
  /** A session of the project in a worktree of the clone whose folder is gone. */
  const deleted = async (name: string, before?: (folder: string) => void) => {
    const folder = `${f.base}/X_worktrees/${name}`;
    git(p.api, 'worktree', 'add', '-q', '-b', name, folder);
    await f.addWorktree(name, folder, p.X);
    await f.addSession(`x-${name}`, p.X, name);
    before?.(folder);
    fs.rmSync(folder, { recursive: true });
    return folder;
  };

  it('PM-31 fails the prompt right after the folder went, while the app still remembers whose it was on disk', async () => {
    const folder = await deleted('just-gone', (path) => { expect(resolveProjectPathCandidates(path)).toEqual([p.api]); });
    open(p.X);
    open(p.api);
    const id = await queued('x-just-gone', 'go');
    expect(await service.driveQueuedPrompts('x-just-gone', folder, 'meta-agent')).toEqual({ kind: 'failed', reason: 'workspace-missing' });
    expect(await status(id)).toBe('failed');
    await queued('x-just-gone', 'and then');
    expect(await service.tryDispatchNextQueuedPrompt('x-just-gone', folder, null, 'completion-handler queue')).toBe(false);
    await settled();
    expect(sent).toEqual([]);
  });

  it.each(['meta-agent', 'send-now'] as const)('PM-31 fails the prompt and names the folder (%s)', async (reason) => {
    const folder = await deleted(`gone-${reason}`);
    open(p.X);
    const id = await queued(`x-gone-${reason}`, 'go');
    expect(await service.driveQueuedPrompts(`x-gone-${reason}`, folder, reason)).toEqual({ kind: 'failed', reason: 'workspace-missing' });
    expect(await h.queue.get(id)).toMatchObject({ status: 'failed', errorMessage: `Project folder is no longer available at ${folder}` });
    // Nor when the turn before it had lost its window.
    const next = await queued(`x-gone-${reason}`, 'and then');
    expect(await service.tryDispatchNextQueuedPrompt(`x-gone-${reason}`, folder, null, 'completion-handler queue')).toBe(false);
    expect(await status(next)).toBe('pending');
    await settled();
    expect(sent).toEqual([]);
    expect(h.openProjectWindow).not.toHaveBeenCalled();
  });
});
