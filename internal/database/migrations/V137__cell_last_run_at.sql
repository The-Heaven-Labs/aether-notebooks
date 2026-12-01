-- The cell footer can show how long a run took (duration_ms) but not when it
-- ran. Persist the completion timestamp so the UI can show it after reloads.
ALTER TABLE cells ADD COLUMN IF NOT EXISTS last_run_at TIMESTAMPTZ;
