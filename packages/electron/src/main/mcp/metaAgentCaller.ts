/** Settle which project a meta-agent tool call acts for. */

import type { ChatSession } from "@nimbalyst/runtime/ai/adapters/sessionStore";
import { AISessionsRepository } from "@nimbalyst/runtime/storage/repositories/AISessionsRepository";
import { canonicalWorktreePath } from "../services/worktreeOwnership";
import { resolveCallerWorkspaceId, sameWorkspaceIdentity } from "../utils/workspaceIdentity";
import type { McpPrincipal } from "./mcpAuth";
import { isOwnWorktree } from "./mcpConnectionIdentity";

/**
 * The project the caller's folder belongs to, except in a worktree of a clone
 * inside a project (or of a folder attached to it). Git names the clone there,
 * while the session was recorded for the project, and it acts for the project.
 *
 * Only the caller's own session row can say so. A lookup by the path alone
 * would give the project to any agent of the clone: the server accepts the
 * worktree as its address, because on disk both are the same repository.
 */
export async function resolveMetaAgentCallerWorkspace(
  principal: McpPrincipal | undefined,
  sessionId: string,
  workspacePath: string,
): Promise<string> {
  const fromFolder = resolveCallerWorkspaceId(workspacePath);
  if (!sessionId) return fromFolder;
  try {
    const session = await AISessionsRepository.get(sessionId);
    if (!session?.workspacePath || !isOwnWorktree(session, workspacePath)) return fromFolder;
    if (sameWorkspaceIdentity(session.workspacePath, fromFolder)) return fromFolder;
    // Only a session token proves which session is calling. Any other caller
    // claims one, and an agent of another project in this folder could claim ours.
    if (principal?.kind !== "session" && (await isSharedWithAnotherProject(session))) return fromFolder;
    return session.workspacePath;
  } catch (error) {
    console.warn("[MetaAgent] Could not look up the calling session; using its folder's project:", error);
    return fromFolder;
  }
}

/**
 * Does a session of another project, archived ones included, work in this
 * session's worktree folder? One can be recorded in the worktree. Others have
 * no worktree row: the folder was opened as a project of its own, by any spelling.
 */
async function isSharedWithAnotherProject(session: ChatSession): Promise<boolean> {
  const { getDatabase } = await import("../database/initialize");
  const { createWorktreeStore } = await import("../services/WorktreeStore");
  const db = getDatabase();
  const ids = await createWorktreeStore(db).getWorktreeSessions(session.worktreeId!);
  const sessions = await AISessionsRepository.getMany(ids);
  if (sessions.some((other) => !sameWorkspaceIdentity(other.workspacePath, session.workspacePath))) return true;

  const { rows: projects } = await db.query<{ workspace_id: string }>("SELECT DISTINCT workspace_id FROM ai_sessions");
  const folder = canonicalWorktreePath(session.worktreePath!);
  return projects.some((project) => canonicalWorktreePath(project.workspace_id) === folder);
}
