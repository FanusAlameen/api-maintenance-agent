CREATE TABLE incidents (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL,
  endpoint_name TEXT NOT NULL CHECK (length(endpoint_name) BETWEEN 1 AND 100),
  monitor_revision INTEGER NOT NULL CHECK (monitor_revision >= 1),
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'superseded')),
  opened_at TEXT NOT NULL,
  triggering_check_id TEXT NOT NULL UNIQUE REFERENCES check_runs(id),
  closed_at TEXT,
  recovery_check_id TEXT UNIQUE REFERENCES check_runs(id),
  CHECK (closed_at IS NULL OR closed_at >= opened_at),
  CHECK ((status = 'open' AND closed_at IS NULL AND recovery_check_id IS NULL)
    OR (status = 'resolved' AND closed_at IS NOT NULL AND recovery_check_id IS NOT NULL)
    OR (status = 'superseded' AND closed_at IS NOT NULL AND recovery_check_id IS NULL))
) STRICT;

CREATE UNIQUE INDEX incidents_one_open_per_endpoint ON incidents(endpoint_id) WHERE status = 'open';
CREATE INDEX incidents_by_opening ON incidents(opened_at DESC, id DESC);
CREATE INDEX incidents_by_endpoint ON incidents(endpoint_id, opened_at DESC, id DESC);
ALTER TABLE check_runs ADD COLUMN incident_id TEXT REFERENCES incidents(id);
CREATE INDEX check_runs_by_incident ON check_runs(incident_id, completed_at, id);

-- Edits to the monitored contract close the old episode without claiming recovery.
-- Pausing and resuming alone retain the episode and reset monitoring streaks via migration 003.
CREATE TRIGGER incidents_supersede_on_configuration_change
AFTER UPDATE OF url, method, expected_status, max_response_time_ms, json_expectations ON endpoints
WHEN OLD.url <> NEW.url OR OLD.method <> NEW.method OR OLD.expected_status <> NEW.expected_status
  OR OLD.max_response_time_ms <> NEW.max_response_time_ms OR OLD.json_expectations <> NEW.json_expectations
BEGIN
  UPDATE incidents SET status = 'superseded', closed_at = max(opened_at, NEW.updated_at)
  WHERE endpoint_id = NEW.id AND status = 'open';
END;
