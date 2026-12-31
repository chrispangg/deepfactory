-- Phase 2 Ticket 1: organizations, teams, factory membership ACLs and scoped invitations.
-- Idempotent: safe on fresh databases, upgraded databases and repeated Control Plane startups.

ALTER TABLE factories ADD COLUMN IF NOT EXISTS organization_id TEXT;
ALTER TABLE factories ADD COLUMN IF NOT EXISTS team_id TEXT;
ALTER TABLE factories ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
ALTER TABLE factories ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'shared';

CREATE INDEX IF NOT EXISTS idx_factories_organization ON factories (organization_id);
CREATE INDEX IF NOT EXISTS idx_factories_team ON factories (team_id);
CREATE INDEX IF NOT EXISTS idx_factories_owner ON factories (owner_user_id);

CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_slug_uniq ON organizations (slug) WHERE slug IS NOT NULL;

CREATE TABLE IF NOT EXISTS organization_members (
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_organization_members_user ON organization_members (user_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_teams_organization ON teams (organization_id);

CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_user ON team_members (user_id);

CREATE TABLE IF NOT EXISTS factory_members (
  factory_id TEXT NOT NULL REFERENCES factories(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (factory_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_factory_members_user ON factory_members (user_id);

CREATE TABLE IF NOT EXISTS scoped_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  role TEXT NOT NULL,
  invited_by TEXT,
  expires_at TEXT,
  accepted_at TEXT,
  accepted_by TEXT,
  revoked_at TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_scoped_invitations_target ON scoped_invitations (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_scoped_invitations_email ON scoped_invitations (email);

DO $$
DECLARE
  owner_id TEXT;
  owner_name TEXT;
  has_legacy BOOLEAN;
  usr RECORD;
  personal_id TEXT;
  now_ts TIMESTAMPTZ := NOW();
BEGIN
  SELECT id, name INTO owner_id, owner_name
  FROM auth_users
  ORDER BY (role = 'admin') DESC, created_at ASC, id ASC
  LIMIT 1;
  IF owner_id IS NULL THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM factories
    WHERE organization_id IS NULL AND COALESCE(kind, 'shared') <> 'personal'
  ) INTO has_legacy;

  IF has_legacy THEN
    INSERT INTO organizations (id, name, slug, created_by, created_at, updated_at)
    VALUES ('org-default', 'Default Organization', 'default', owner_id, now_ts, now_ts)
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO organization_members (organization_id, user_id, role, created_at)
    VALUES ('org-default', owner_id, 'owner', now_ts)
    ON CONFLICT (organization_id, user_id) DO NOTHING;
    INSERT INTO teams (id, organization_id, name, created_at, updated_at)
    VALUES ('team-default', 'org-default', 'Default Team', now_ts, now_ts)
    ON CONFLICT (id) DO NOTHING;
    INSERT INTO team_members (team_id, user_id, role, created_at)
    VALUES ('team-default', owner_id, 'admin', now_ts)
    ON CONFLICT (team_id, user_id) DO NOTHING;

    -- Materialize legacy access as explicit membership on the default org/team instead of
    -- reintroducing a global read-all bypass. Existing roles map to the closest Factory role.
    INSERT INTO organization_members (organization_id, user_id, role, created_at)
    SELECT 'org-default', u.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'member' END, now_ts
    FROM auth_users u
    ON CONFLICT (organization_id, user_id) DO NOTHING;
    INSERT INTO team_members (team_id, user_id, role, created_at)
    SELECT 'team-default', u.id, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'member' END, now_ts
    FROM auth_users u
    ON CONFLICT (team_id, user_id) DO NOTHING;

    INSERT INTO factory_members (factory_id, user_id, role, created_at)
    SELECT f.id, u.id,
      CASE
        WHEN f.owner_user_id = u.id OR (f.owner_user_id IS NULL AND u.id = owner_id) THEN 'owner'
        WHEN u.role = 'viewer' THEN 'viewer'
        WHEN u.role IN ('operator', 'member') THEN 'manager'
        ELSE 'owner'
      END,
      now_ts
    FROM factories f
    CROSS JOIN auth_users u
    WHERE f.organization_id IS NULL AND COALESCE(f.kind, 'shared') <> 'personal'
    ON CONFLICT (factory_id, user_id) DO NOTHING;

    UPDATE factories
    SET organization_id = 'org-default',
        team_id = 'team-default',
        owner_user_id = COALESCE(owner_user_id, owner_id),
        kind = 'shared'
    WHERE organization_id IS NULL AND COALESCE(kind, 'shared') <> 'personal';

    INSERT INTO factory_members (factory_id, user_id, role, created_at)
    SELECT id, COALESCE(owner_user_id, owner_id), 'owner', now_ts
    FROM factories
    WHERE COALESCE(kind, 'shared') <> 'personal'
    ON CONFLICT (factory_id, user_id) DO NOTHING;
  END IF;

  FOR usr IN SELECT id, name, email FROM auth_users ORDER BY created_at ASC, id ASC LOOP
    SELECT id INTO personal_id FROM factories
    WHERE kind = 'personal' AND owner_user_id = usr.id
    LIMIT 1;
    IF personal_id IS NULL THEN
      personal_id := 'pf-' || substr(md5(usr.id), 1, 8);
      INSERT INTO factories
        (id, name, definition_mode, repos_json, status, version, wake_count_window, next_task_seq, organization_id, team_id, owner_user_id, kind, created_at, updated_at)
      VALUES
        (personal_id, COALESCE(NULLIF(usr.name, ''), NULLIF(usr.email, ''), 'Personal') || ' Personal Factory', 'auto', '[]', 'active', 0, 0, 1, NULL, NULL, usr.id, 'personal', now_ts, now_ts)
      ON CONFLICT (id) DO NOTHING;
    END IF;
    INSERT INTO factory_members (factory_id, user_id, role, created_at)
    VALUES (personal_id, usr.id, 'owner', now_ts)
    ON CONFLICT (factory_id, user_id) DO NOTHING;
  END LOOP;

  -- Existing shared factories with an explicit owner get an owner membership.
  INSERT INTO factory_members (factory_id, user_id, role, created_at)
  SELECT id, owner_user_id, 'owner', now_ts
  FROM factories
  WHERE owner_user_id IS NOT NULL AND COALESCE(kind, 'shared') <> 'personal'
  ON CONFLICT (factory_id, user_id) DO NOTHING;
END $$;
