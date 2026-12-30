// @vitest-environment jsdom
//
// The Git panel closes its branch menu as it asks for a session, so when main
// refuses, this listener is the only place left that can tell the person.
//
// Real: the event, the session actions and store, main's handler and SQLite.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, renderHook } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>(), db: null as any, broken: false, userData: `${process.env.TMPDIR || '/tmp'}/open-worktree-session-userdata-${process.pid}` }));

vi.mock('electron', () => ({
  app: { getPath: () => h.userData, on: vi.fn(), getName: () => 'x', getVersion: () => '1' },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../main/utils/ipcRegistry', () => ({ safeHandle: (k: string, f: any) => h.handlers.set(k, f), safeOn: vi.fn(), removeHandler: vi.fn() }));
vi.mock('../../../main/database/PGLiteDatabaseWorker', () => ({ database: { query: async (sql: string, params?: unknown[]) => {
  if (h.broken) throw new Error('disk I/O error in worktree w-1');
  return h.db.query(sql, params);
} } }));
vi.mock('../../../main/services/analytics/AnalyticsService', () => ({ AnalyticsService: { getInstance: () => ({ nextSessionOrdinal: () => 1, sendEvent: vi.fn() }) } }));
vi.mock('../../../main/services/FeatureUsageService', () => ({ FEATURES: {}, FeatureUsageService: { getInstance: () => ({ recordUsage: vi.fn() }) } }));
vi.mock('../../../main/ipc/sessionPromptResponseHandler', () => ({ registerSessionPromptResponseHandler: vi.fn() }));
vi.mock('../../../main/services/ai/remoteSessions', () => ({ remoteSessions: {} }));
vi.mock('../../../main/utils/gitUncommittedFiles', () => ({ getCachedUncommittedFiles: vi.fn() }));
vi.mock('@nimbalyst/runtime/ai/server', async () => ({ SessionManager: (await import('@nimbalyst/runtime/ai/server/SessionManager')).SessionManager, ProviderFactory: {} }));
vi.mock('@nimbalyst/runtime/ai/server/transcript', () => ({ TranscriptProjector: {} }));

import { store } from '@nimbalyst/runtime/store';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { SQLiteDatabase } from '../../../main/database/sqlite/SQLiteDatabase';
import { registerSessionHandlers } from '../../../main/ipc/SessionHandlers';
import { createPGLiteSessionStore } from '../../../main/services/PGLiteSessionStore';
import { createWorktreeStore } from '../../../main/services/WorktreeStore';
import { errorNotificationService } from '../../services/ErrorNotificationService';
import { activeWorkspacePathAtom } from '../../store/atoms/openProjects';
import { selectedWorkstreamAtom, sessionRegistryAtom } from '../../store/atoms/sessions';
import { initWorkstreamState } from '../../store/atoms/workstreamState';
import { useOpenWorktreeSessionRequests } from '../useOpenWorktreeSessionRequests';

const [X, api] = ['/projects/X', '/projects/X/api'];
const TITLE = 'Could not open a session for this branch';
let dir = '';
const setActiveMode = vi.fn();
const invoke = vi.fn(async (channel: string, ...args: any[]) => h.handlers.get(channel)?.({}, ...args) ?? null);
const pick = (worktreeId: string) => window.dispatchEvent(new CustomEvent('nimbalyst:open-worktree-session', { detail: { worktreeId } }));
const shown = () => errorNotificationService.getAll().map(({ severity, title, message }) => ({ severity, title, message }));
const rows = async () => (await h.db.query('SELECT id, workspace_id, worktree_id FROM ai_sessions')).rows;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-worktree-session-'));
  h.db = new SQLiteDatabase({ dbDir: dir, schemaDir: path.resolve(__dirname, '../../../main/database/sqlite/schemas'), sampleRate: 0 });
  await h.db.initialize();
  AISessionsRepository.setStore(createPGLiteSessionStore(h.db, async () => {}));
  const worktrees = createWorktreeStore(h.db);
  for (const [id, projectPath] of [['solo', X], ['fix', api], ['shelved', api]]) {
    await worktrees.create({ id, name: id, path: `${projectPath}_worktrees/${id}`, branch: id, baseBranch: 'main', projectPath, createdAt: Date.now() });
  }
  await worktrees.updateArchived('shelved', true);
  await registerSessionHandlers();
}, 60_000);
afterAll(async () => {
  await h.db?.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(h.userData, { recursive: true, force: true });
});
beforeEach(async () => {
  vi.clearAllMocks();
  h.broken = false;
  await h.db.query('DELETE FROM ai_sessions');
  (window as any).electronAPI = { invoke };
  initWorkstreamState(api);
  store.set(activeWorkspacePathAtom, api);
  store.set(sessionRegistryAtom, new Map());
  store.set(selectedWorkstreamAtom(api), null);
  renderHook(() => useOpenWorktreeSessionRequests(setActiveMode));
});
afterEach(() => {
  cleanup();
  errorNotificationService.clearAll();
});

it.each([
  ['a branch in another project\'s worktree', 'solo', 'This branch is checked out in a worktree of the project X. Open that project to work on it.'],
  ['a branch whose worktree was archived', 'shelved', "This branch's worktree was archived."],
  ['a branch whose worktree has no row', 'gone', "This branch's worktree is no longer recorded."],
])('PM-4 says why %s did not open, leaves nothing half-made, and opens the next one', async (_name, worktreeId, message) => {
  pick(worktreeId);
  await vi.waitFor(() => expect(shown()).toEqual([{ severity: 'error', title: TITLE, message }]));
  expect(setActiveMode).not.toHaveBeenCalled();
  expect(store.get(sessionRegistryAtom).size).toBe(0);
  expect(store.get(selectedWorkstreamAtom(api))).toBeNull();
  expect(await rows()).toEqual([]);

  pick('fix');
  await vi.waitFor(() => expect(setActiveMode).toHaveBeenCalledWith('agent'));
  const [row] = await rows();
  expect(row).toMatchObject({ workspace_id: api, worktree_id: 'fix' });
  expect(store.get(selectedWorkstreamAtom(api))).toMatchObject({ type: 'worktree', id: row.id });
  expect(shown()).toHaveLength(1);
});

it('PM-4 keeps the raw text of any other failure for the log', async () => {
  h.broken = true;
  pick('fix');
  await vi.waitFor(() => expect(shown()).toEqual([
    { severity: 'error', title: TITLE, message: 'The session could not be opened. Check the logs for details.' },
  ]));
  expect(setActiveMode).not.toHaveBeenCalled();
});

// Made before main refused them. Whoever has one keeps it.
it('PM-12 opens the session that already is in another project\'s worktree', async () => {
  await AISessionsRepository.create({ id: 'api-solo', provider: 'claude-code', title: 'Old', workspaceId: api, worktreeId: 'solo' });
  store.set(sessionRegistryAtom, new Map([['api-solo', {
    id: 'api-solo', title: 'Old', provider: 'claude-code', sessionType: 'session', workspaceId: api, worktreeId: 'solo', parentSessionId: null,
    childCount: 0, uncommittedCount: 0, createdAt: 1, updatedAt: 1, messageCount: 0, isArchived: false, isPinned: false,
  }]]));

  pick('solo');
  await vi.waitFor(() => expect(setActiveMode).toHaveBeenCalledWith('agent'));
  expect(store.get(selectedWorkstreamAtom(api))).toMatchObject({ type: 'worktree', id: 'api-solo' });
  expect(await rows()).toHaveLength(1);
  expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:create')).toEqual([]);
  expect(shown()).toEqual([]);
});
