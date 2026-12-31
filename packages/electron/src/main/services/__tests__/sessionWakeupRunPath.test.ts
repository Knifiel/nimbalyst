// @vitest-environment node
/**
 * The path a wakeup's run starts with, stored next to the project it waits for
 * (fork migration 1002). On both database engines, through the real migration
 * (SQLite) and the real worker.js blocks (PGLite): a wakeup that was already
 * waiting when the column came keeps its row, and has no such path.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { SQLiteDatabase } from '../../database/sqlite/SQLiteDatabase';
import { createPGLiteSessionWakeupsStore } from '../PGLiteSessionWakeupsStore';

type Db = { query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }> };

const DATABASE_DIR = path.resolve(__dirname, '..', '..', 'database');

/** The first statement block worker.js runs after `marker` */
function workerDdl(marker: string): string {
  const source = fs.readFileSync(path.join(DATABASE_DIR, 'worker.js'), 'utf8');
  const start = source.indexOf(marker);
  const ddl = source.slice(start).match(/exec\(`([\s\S]*?)`\)/);
  if (start < 0 || !ddl) throw new Error(`"${marker}" not found in worker.js`);
  return ddl[1];
}

const insertBefore = `INSERT INTO ai_session_wakeups (id, session_id, workspace_id, prompt, fire_at) VALUES ('before', 's1', '/ws_worktrees/task', 'check', '2030-01-01T00:00:00.000Z')`;

describe.each(['sqlite', 'pglite'] as const)('the run path of a wakeup (%s)', (engine) => {
  let tmp: string;
  let db: Db;
  let close: () => Promise<void>;

  beforeEach(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nim-wakeup-run-path-'));
    if (engine === 'pglite') {
      const pglite = new PGlite();
      await pglite.exec("CREATE TABLE ai_sessions (id TEXT PRIMARY KEY); INSERT INTO ai_sessions VALUES ('s1'), ('s2')");
      await pglite.exec(workerDdl('Creating ai_session_wakeups table'));
      await pglite.exec(insertBefore);
      // Every launch runs the block again.
      for (let launch = 0; launch < 2; launch++) await pglite.exec(workerDdl('Mirror of SQLite migration 1002'));
      db = pglite as Db;
      close = () => pglite.close();
      return;
    }
    const open = async () => {
      const sqlite = new SQLiteDatabase({ dbDir: path.join(tmp, 'sqlite-db'), schemaDir: path.join(DATABASE_DIR, 'sqlite', 'schemas'), log: () => {} });
      await sqlite.initialize();
      return sqlite;
    };
    // As the build before this migration left it.
    const before = await open();
    for (const sql of [
      'ALTER TABLE ai_session_wakeups DROP COLUMN run_path',
      'DELETE FROM _migrations WHERE version = 1002',
      "INSERT INTO ai_sessions (id, workspace_id, provider) VALUES ('s1', '/ws', 'claude-code'), ('s2', '/ws', 'claude-code')",
      insertBefore,
    ]) before.getRawHandle()!.exec(sql);
    await before.close();
    await (await open()).close();
    const sqlite = await open();
    db = sqlite;
    close = () => sqlite.close();
  }, 60_000);
  afterEach(async () => {
    await close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps a wakeup from before the column, without a run path', async () => {
    const row = await createPGLiteSessionWakeupsStore(db).get('before');
    expect(row).toMatchObject({ id: 'before', workspaceId: '/ws_worktrees/task', prompt: 'check', status: 'pending' });
    expect(row!.runPath).toBeUndefined();
  });

  it('gives back the run path a wakeup was created with, after every change of its status', async () => {
    const store = createPGLiteSessionWakeupsStore(db);
    const created = await store.create({ id: 'w', sessionId: 's2', workspaceId: '/ws', runPath: '/ws_worktrees/task', prompt: 'p', fireAt: Date.now() + 60_000 });
    expect(created).toMatchObject({ workspaceId: '/ws', runPath: '/ws_worktrees/task' });
    for (const change of [store.markWaitingForWorkspace, store.markFiring, store.markWaitingForWorkspace, store.bumpToNow, store.markOverdue]) {
      expect(await change('w')).toMatchObject({ workspaceId: '/ws', runPath: '/ws_worktrees/task' });
    }
    expect(await store.listActiveForWorkspace('/ws')).toMatchObject([{ id: 'w', runPath: '/ws_worktrees/task' }]);
    // Another caller names only the project.
    expect((await store.create({ id: 'plain', sessionId: 's2', workspaceId: '/ws', prompt: 'p', fireAt: Date.now() })).runPath).toBeUndefined();
  });
});
