-- Migration 140: First Light onboarding.
--
-- users.onboarding holds the per-user tour document (see
-- internal/api/onboarding_handlers.go). Existing accounts are marked legacy so
-- the release never opens an unprompted tour on the installed base; accounts
-- created after this migration keep the empty default and start onboarding on
-- first login.
--
-- connectors.is_demo marks the org's built-in sample connector. A second demo
-- row can never exist (partial unique index), and every management surface
-- filters the flag out.
--
-- Locking: the ALTER below takes an ACCESS EXCLUSIVE lock on users and the
-- backfill UPDATE runs in the same transaction, so reads of users block for the
-- duration of the scan. The non-concurrent CREATE UNIQUE INDEX also takes a
-- SHARE lock on connectors, so connector writes block while it builds.
-- Acceptable at this project's scale.
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE connectors ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT false;

-- The slot deliberately includes soft-deleted rows: a trashed demo keeps the
-- slot, so a second one can never be created and a later restore cannot hit a
-- unique violation. Seeding must therefore resurrect rather than re-insert:
--   INSERT ... ON CONFLICT (org_id) WHERE is_demo
--   DO UPDATE SET deleted_at = NULL RETURNING id
-- The ON CONFLICT predicate must match this index exactly (a weaker
-- "WHERE is_demo AND deleted_at IS NULL" fails with 42P10).
CREATE UNIQUE INDEX IF NOT EXISTS idx_connectors_demo_per_org
  ON connectors (org_id) WHERE is_demo;

-- The backfill is one-shot (guarded by schema_migrations) and must never be
-- re-applied after new accounts exist, or it would mark them legacy too.
-- +backfill:start
UPDATE users
   SET onboarding = '{"version":1,"legacy":true}'::jsonb
 WHERE onboarding = '{}'::jsonb;
-- +backfill:end
