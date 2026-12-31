-- ----------------------------------------------------------------------------
-- 1002_wakeup_run_path (fork-only)
--
-- The path a wakeup's run is started with: the one it was scheduled from, a
-- worktree or the project. workspace_id names the project, whose window the
-- wakeup waits for. NULL on rows written before this column, whose
-- workspace_id is both.
--
-- Column only: no row is rewritten or removed.
--
-- PGLite mirror: worker.js, "Mirror of SQLite migration 1002". It runs on every
-- launch, which is safe because the statement uses IF NOT EXISTS.
-- ----------------------------------------------------------------------------

ALTER TABLE ai_session_wakeups ADD COLUMN run_path TEXT;
