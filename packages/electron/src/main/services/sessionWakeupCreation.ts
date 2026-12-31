/**
 * Persist a session wakeup, arm the scheduler for it, and tell every window.
 *
 * Shared by the CLI's ScheduleWakeup tool and usage-limit auto-resume. Creating
 * a wakeup cancels any other active one for the same session (store contract).
 */

import { BrowserWindow } from 'electron';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import type { SessionWakeup, SessionWakeupsStore } from './PGLiteSessionWakeupsStore';
import { SessionWakeupScheduler } from './SessionWakeupScheduler';

export interface CreateWakeupRequest {
  sessionId: string;
  /** The path of the turn, which its run starts with; it waits for the window of the session's project. */
  workspacePath: string;
  prompt: string;
  reason: string;
  fireAt: Date;
}

export async function createSessionWakeup(
  store: SessionWakeupsStore,
  request: CreateWakeupRequest,
): Promise<SessionWakeup> {
  const session = await AISessionsRepository.get(request.sessionId);
  const row = await store.create({
    id: `wakeup-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    sessionId: request.sessionId,
    workspaceId: session?.workspacePath || request.workspacePath,
    runPath: request.workspacePath,
    prompt: request.prompt,
    reason: request.reason,
    fireAt: request.fireAt,
  });
  SessionWakeupScheduler.getInstance().onCreated(row);

  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send('wakeup:changed', row);
    } catch {
      // ignore -- window destroyed mid-send
    }
  }
  return row;
}
