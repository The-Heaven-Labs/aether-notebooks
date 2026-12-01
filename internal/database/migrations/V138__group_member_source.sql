-- #312: distinguish members an identity provider synced into a group from
-- ones an admin added directly. SSO removal only deletes 'sso' rows.
ALTER TABLE group_members ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE group_members DROP CONSTRAINT IF EXISTS group_members_source_check;
ALTER TABLE group_members ADD CONSTRAINT group_members_source_check
  CHECK (source IN ('manual', 'sso', 'system'));
