/**
 * Real git repositories, worktrees and database rows for a project `X` with a
 * separate clone `X/api` inside it, which is also opened as its own project.
 *
 * `solo` is the folder most of this is about: a worktree of the clone made from
 * `X`. Its database row names `X`, while git on disk names `X/api`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AISessionsRepository } from '@nimbalyst/runtime/storage/repositories/AISessionsRepository';
import { AgentMessagesRepository } from '@nimbalyst/runtime/storage/repositories/AgentMessagesRepository';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createPGLiteAgentMessagesStore } from '../../services/PGLiteAgentMessagesStore';
import { createPGLiteSessionStore } from '../../services/PGLiteSessionStore';
import { createWorktreeStore } from '../../services/WorktreeStore';
import { clearWorktreeIdentityCache } from '../../utils/workspaceDetection';

for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' }).toString();
}

function initRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
}

export type NestedCloneFixture = Awaited<ReturnType<typeof createNestedCloneFixture>>;

export async function createNestedCloneFixture() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'nested-clone-')));
  const at = (...parts: string[]) => path.join(base, ...parts);
  const paths = {
    X: at('X'),
    api: at('X/api'),
    B: at('B'),
    /** A folder attached to `X`, also a repository, with a worktree made from `X`. */
    attached: at('attached'),
    own: at('X_worktrees/own'),
    solo: at('X_worktrees/solo'),
    group: at('X_worktrees/group'),
    groupApi: at('X_worktrees/group/api'),
    archived: at('X_worktrees/archived'),
    fix: at('X/api_worktrees/fix'),
    attachedTree: at('attached_worktrees/tree'),
    /** A worktree of the clone made with git by hand: no database row. */
    byHand: at('X_worktrees/by-hand'),
  };
  for (const repo of [paths.X, paths.api, paths.B, paths.attached]) initRepo(repo);
  const checkouts: Array<[repo: string, branch: string, folder: string]> = [
    [paths.X, 'own', paths.own], [paths.X, 'group', paths.group],
    [paths.api, 'solo', paths.solo], [paths.api, 'group', paths.groupApi], [paths.api, 'archived', paths.archived],
    [paths.api, 'fix', paths.fix], [paths.api, 'by-hand', paths.byHand],
    [paths.attached, 'tree', paths.attachedTree],
  ];
  for (const [repo, branch, folder] of checkouts) git(repo, 'worktree', 'add', '-q', '-b', branch, folder);

  const db: any = new SQLiteDatabase({ dbDir: at('db'), schemaDir: path.resolve(__dirname, '../../database/sqlite/schemas') } as any);
  await db.initialize();
  AISessionsRepository.setStore(createPGLiteSessionStore(db, async () => {}) as any);
  AgentMessagesRepository.setStore(createPGLiteAgentMessagesStore(db, async () => {}) as any);
  const worktrees = createWorktreeStore(db);
  const addWorktree = (id: string, folder: string, projectPath: string, extra: Record<string, unknown> = {}) =>
    worktrees.create({ id, name: id, path: folder, branch: id, baseBranch: 'main', projectPath, createdAt: Date.now(), ...extra } as any);
  await addWorktree('own', paths.own, paths.X);
  await addWorktree('solo', paths.solo, paths.X, { sourceFolderPath: paths.api });
  await addWorktree('group', paths.group, paths.X, { groupId: 'group' });
  await addWorktree('group-api', paths.groupApi, paths.X, { groupId: 'group', sourceFolderPath: paths.api });
  await addWorktree('archived', paths.archived, paths.X, { sourceFolderPath: paths.api });
  await worktrees.updateArchived('archived', true);
  await addWorktree('fix', paths.fix, paths.api);
  await addWorktree('attached-tree', paths.attachedTree, paths.X, { sourceFolderPath: paths.attached });

  const addSession = async (id: string, workspaceId: string, worktreeId?: string, provider = 'openai-codex') => {
    await AISessionsRepository.create({ id, provider, model: `${provider}:m`, title: `title of ${id}`, workspaceId, ...(worktreeId ? { worktreeId } : {}) } as any);
  };
  await addSession('x-root', paths.X);
  await addSession('x-own', paths.X, 'own');
  await addSession('x-solo', paths.X, 'solo');
  await addSession('x-group', paths.X, 'group');
  await addSession('x-group-api', paths.X, 'group-api');
  await addSession('x-archived', paths.X, 'archived');
  await addSession('x-attached-tree', paths.X, 'attached-tree');
  await addSession('api-root', paths.api);
  await addSession('api-fix', paths.api, 'fix');
  await addSession('b-root', paths.B);
  clearWorktreeIdentityCache();

  return {
    base, paths, db, worktrees, addWorktree, addSession,
    rows: async (sql: string, params?: unknown[]): Promise<any[]> => (await db.query(sql, params)).rows,
    dispose: async () => {
      await db.close?.();
      clearWorktreeIdentityCache();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}
