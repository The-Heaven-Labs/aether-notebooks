-- Migration 142: re-run the First Light legacy backfill for accounts that
-- existed before V140 was applied.
--
-- V140 marked pre-existing accounts legacy so the release never auto-starts a
-- tour on the installed base. In environments where V140 was applied before the
-- backfill statement was finalised, schema_migrations already recorded the
-- version and the UPDATE never ran — leaving long-lived accounts (such as the
-- dev org's owner) with an empty onboarding document and unprompted tours.
--
-- This migration is a one-shot, idempotent repair: it marks every account
-- created before V140 was applied. Accounts created after V140 keep the empty
-- default and start onboarding on first login. It never runs again because
-- schema_migrations records V142; the timestamp is read from V140's own
-- recorded applied_at, so the boundary is the original rollout, not this one.
UPDATE users
   SET onboarding = jsonb_set(onboarding, '{legacy}', 'true'::jsonb, true)
 WHERE created_at < (
         SELECT applied_at FROM schema_migrations WHERE version = '140_onboarding'
       )
   AND jsonb_typeof(onboarding) = 'object'
   AND onboarding->>'legacy' IS DISTINCT FROM 'true';
