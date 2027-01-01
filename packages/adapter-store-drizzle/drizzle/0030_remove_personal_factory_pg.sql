-- Remove the mandatory Personal Factory concept.
-- Empty auto-created personal Factories are deleted; non-empty legacy personal Factories become
-- normal owner-owned private Factories with their content, IDs and owner membership preserved.
-- Idempotent: safe on fresh databases, upgraded databases and repeated Control Plane startups.

DO $$
DECLARE
  f RECORD;
  has_content BOOLEAN;
  has_other_members BOOLEAN;
  owner_id TEXT;
BEGIN
  FOR f IN SELECT id, owner_user_id FROM factories WHERE kind = 'personal' LOOP
    SELECT (
      EXISTS (SELECT 1 FROM tasks WHERE factory_id = f.id)
      OR EXISTS (SELECT 1 FROM blueprint_runs WHERE factory_id = f.id)
      OR EXISTS (SELECT 1 FROM runs WHERE factory_id = f.id)
      OR EXISTS (SELECT 1 FROM factory_messages WHERE factory_id = f.id)
      OR EXISTS (SELECT 1 FROM library_documents WHERE factory_id = f.id)
    ) INTO has_content;
    SELECT EXISTS (
      SELECT 1 FROM factory_members m
      WHERE m.factory_id = f.id
        AND (m.user_id IS DISTINCT FROM f.owner_user_id OR m.role <> 'owner')
    ) INTO has_other_members;

    IF NOT has_content AND NOT has_other_members THEN
      DELETE FROM factories WHERE id = f.id;
    ELSE
      UPDATE factories
      SET kind = 'private', organization_id = NULL, team_id = NULL, updated_at = NOW()
      WHERE id = f.id;
      owner_id := COALESCE(
        f.owner_user_id,
        (SELECT user_id FROM factory_members WHERE factory_id = f.id AND role = 'owner' ORDER BY created_at ASC LIMIT 1),
        (SELECT user_id FROM factory_members WHERE factory_id = f.id ORDER BY created_at ASC LIMIT 1)
      );
      IF owner_id IS NOT NULL THEN
        UPDATE factories SET owner_user_id = owner_id WHERE id = f.id AND owner_user_id IS NULL;
        INSERT INTO factory_members (factory_id, user_id, role, created_at)
        VALUES (f.id, owner_id, 'owner', NOW())
        ON CONFLICT (factory_id, user_id) DO UPDATE SET role = 'owner';
      END IF;
    END IF;
  END LOOP;
END $$;
