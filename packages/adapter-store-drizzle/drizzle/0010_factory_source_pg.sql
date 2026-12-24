-- The repo that brought its own factory, for tasks and runs that use one

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS factory_source JSONB;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS factory_source JSONB;
