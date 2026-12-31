/**
 * Which project's window takes a session's prompts.
 *
 * The folder they run in cannot say: on disk, a worktree of a clone inside the
 * project belongs to the clone, which may be open in a window of its own. The
 * session's row names the project.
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

async function lookUp(sessionId: string) {
  try {
    return await AISessionsRepository.get(sessionId);
  } catch (error) {
    logger.main.warn(`[SessionWindowProject] Could not look up session ${sessionId}:`, error);
    return null;
  }
}
