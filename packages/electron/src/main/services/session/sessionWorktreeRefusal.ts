import * as path from 'path';
import { database } from '../../database/PGLiteDatabaseWorker';
import { sameWorkspaceIdentity } from '../../utils/workspaceIdentity';
import { createWorktreeStore } from '../WorktreeStore';

/**
 * Why a new session of `workspaceId` may not be put in this worktree, in words
 * for the person who asked, or null when it may.
 *
 * Whose worktree it is comes from its row. The folders cannot say: a worktree
 * of a clone inside a project names the clone, and an agent can move them. The
 * Git panel offers the branches of a clone and of the project around it alike,
 * so a worktree of the other one is an ordinary thing to be asked for.
 *
 * Throws when the row cannot be read, so that no session is made unchecked.
 */
export async function sessionWorktreeRefusal(worktreeId: string, workspaceId: string): Promise<string | null> {
  const worktree = await createWorktreeStore(database).get(worktreeId);
  if (!worktree) return "This branch's worktree is no longer recorded.";
  if (!sameWorkspaceIdentity(worktree.projectPath, workspaceId)) {
    return `This branch is checked out in a worktree of the project ${path.basename(worktree.projectPath)}. Open that project to work on it.`;
  }
  return worktree.isArchived ? "This branch's worktree was archived." : null;
}
