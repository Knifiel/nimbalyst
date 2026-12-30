/**
 * Which project's window takes a session's prompts, and which folder they run in.
 *
 * The two differ in a worktree. The folder cannot say which project it is for:
 * on disk, a worktree of a clone inside the project belongs to the clone, which
 * may be open in a window of its own. The session's row names the project.
 */
import * as fs from 'fs';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { logger } from '../../utils/logger';

/**
 * The project in the session's own row; `runFolder` when there is no answer.
 * Null when the session's own folder is gone. Its prompts have to fail then:
 * with only the project left, they would run there instead.
 */
export async function sessionWindowProject(sessionId: string, runFolder: string): Promise<string | null> {
  const project = (await lookUp(sessionId))?.workspacePath;
  if (!project || project === runFolder) return runFolder;
  return fs.existsSync(runFolder) ? project : null;
}

/** The folder the session works in: its worktree, or else its project. */
export async function sessionRunFolder(sessionId: string, project: string): Promise<string> {
  return (await lookUp(sessionId))?.worktreePath ?? project;
}

async function lookUp(sessionId: string) {
  try {
    return await AISessionsRepository.get(sessionId);
  } catch (error) {
    logger.main.warn(`[SessionWindowProject] Could not look up session ${sessionId}:`, error);
    return null;
  }
}
