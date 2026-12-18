-- B04: optimistic concurrency and the durable runtime-step queue (R2).

-- Commit counter: an update succeeds only if the revision it read is still current.
ALTER TABLE tasks ADD COLUMN revision bigint NOT NULL DEFAULT 0;

-- At most one job per task. A job is claimable when a step is requested and nobody holds it,
-- or when its holder's lease expired (the holder crashed or stalled mid-step).
-- Lease times use the database clock, so workers' clocks do not matter.
CREATE TABLE task_jobs (
  task_id text PRIMARY KEY REFERENCES tasks (id) ON DELETE CASCADE,
  device_id text NOT NULL,
  requested boolean NOT NULL DEFAULT true,
  lease_token uuid,
  lease_owner text,
  lease_expires_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  requested_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((lease_token IS NULL) = (lease_expires_at IS NULL))
);
CREATE INDEX task_jobs_claimable ON task_jobs (requested_at)
  WHERE requested OR lease_token IS NOT NULL;
