-- An ON_HOLD job is parked and must not stop a mechanic from starting another build.
-- Narrow "one active job per mechanic" from (IN_PROGRESS, ON_HOLD) to IN_PROGRESS only.
-- Relaxing a unique index never conflicts with existing rows, so this is safe to apply live.

DROP INDEX IF EXISTS "assembly_tasks_one_active_per_mechanic";

CREATE UNIQUE INDEX IF NOT EXISTS "assembly_tasks_one_running_per_mechanic"
  ON "assembly_tasks" ("assigned_to_id")
  WHERE "status" = 'IN_PROGRESS' AND "assigned_to_id" IS NOT NULL;
