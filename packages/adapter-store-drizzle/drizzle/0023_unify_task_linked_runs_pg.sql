-- Ticket 2: unify Task links into one `linked_run_ids_json` list.
-- Merges `linked_run_ids_json` + `linked_blueprint_run_ids_json` (dedup, order-preserving),
-- then drops the legacy Blueprint-Run-only column. Idempotent on fresh and upgraded databases.

DO $migration$
DECLARE
  task_row record;
  runs jsonb;
  blueprints jsonb;
  merged jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'tasks'
      AND column_name = 'linked_blueprint_run_ids_json'
  ) THEN
    FOR task_row IN
      SELECT id, linked_run_ids_json, linked_blueprint_run_ids_json FROM tasks
    LOOP
      runs := COALESCE(
        CASE
          WHEN task_row.linked_run_ids_json IS NULL OR btrim(task_row.linked_run_ids_json) = ''
            THEN '[]'::jsonb
          ELSE task_row.linked_run_ids_json::jsonb
        END,
        '[]'::jsonb
      );
      blueprints := COALESCE(
        CASE
          WHEN task_row.linked_blueprint_run_ids_json IS NULL
            OR btrim(task_row.linked_blueprint_run_ids_json) = ''
            THEN '[]'::jsonb
          ELSE task_row.linked_blueprint_run_ids_json::jsonb
        END,
        '[]'::jsonb
      );
      IF jsonb_typeof(runs) <> 'array' THEN
        runs := '[]'::jsonb;
      END IF;
      IF jsonb_typeof(blueprints) <> 'array' THEN
        blueprints := '[]'::jsonb;
      END IF;

      SELECT COALESCE(jsonb_agg(item ORDER BY first_pos), '[]'::jsonb)
        INTO merged
      FROM (
        SELECT item, MIN(pos) AS first_pos
        FROM (
          SELECT value AS item, row_number() OVER () AS pos
          FROM jsonb_array_elements_text(runs)
          UNION ALL
          SELECT value AS item, 1000000 + row_number() OVER () AS pos
          FROM jsonb_array_elements_text(blueprints)
        ) combined
        GROUP BY item
      ) unique_items;

      UPDATE tasks SET linked_run_ids_json = merged::text WHERE id = task_row.id;
    END LOOP;

    ALTER TABLE tasks DROP COLUMN linked_blueprint_run_ids_json;
  END IF;
END $migration$;
