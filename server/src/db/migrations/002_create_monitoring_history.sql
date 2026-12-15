ALTER TABLE endpoints ADD COLUMN monitor_revision INTEGER NOT NULL DEFAULT 1 CHECK (monitor_revision >= 1);
ALTER TABLE endpoints ADD COLUMN next_check_at TEXT;
ALTER TABLE endpoints ADD COLUMN monitoring_state TEXT NOT NULL DEFAULT 'unknown'
  CHECK (monitoring_state IN ('unknown', 'healthy', 'failing'));
ALTER TABLE endpoints ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0);
ALTER TABLE endpoints ADD COLUMN consecutive_successes INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_successes >= 0);
ALTER TABLE endpoints ADD COLUMN last_applied_check_sequence INTEGER NOT NULL DEFAULT 0
  CHECK (last_applied_check_sequence >= 0);

UPDATE endpoints SET next_check_at = created_at WHERE enabled = 1;

CREATE TRIGGER endpoints_initial_monitor_schedule
AFTER INSERT ON endpoints WHEN NEW.enabled = 1
BEGIN
  UPDATE endpoints SET next_check_at = NEW.created_at WHERE id = NEW.id;
END;

CREATE TRIGGER endpoints_refresh_monitor_revision
AFTER UPDATE OF url, method, expected_status, max_response_time_ms, json_expectations, enabled ON endpoints
WHEN OLD.url <> NEW.url OR OLD.method <> NEW.method OR OLD.expected_status <> NEW.expected_status
  OR OLD.max_response_time_ms <> NEW.max_response_time_ms
  OR OLD.json_expectations <> NEW.json_expectations OR OLD.enabled <> NEW.enabled
BEGIN
  UPDATE endpoints SET
    monitor_revision = OLD.monitor_revision + 1,
    next_check_at = CASE WHEN NEW.enabled = 1 THEN NEW.updated_at END,
    monitoring_state = 'unknown',
    consecutive_failures = 0,
    consecutive_successes = 0,
    last_applied_check_sequence = 0
  WHERE id = NEW.id;
END;

-- Endpoint identity is historical. Deleting a registry row leaves its runs intact.
CREATE TABLE check_runs (
  id TEXT PRIMARY KEY,
  endpoint_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('external', 'demo')),
  monitor_revision INTEGER NOT NULL CHECK (monitor_revision >= 1),
  check_sequence INTEGER NOT NULL CHECK (check_sequence >= 1),
  endpoint_name TEXT NOT NULL CHECK (length(endpoint_name) BETWEEN 1 AND 100),
  started_at TEXT NOT NULL,
  completed_at TEXT NOT NULL CHECK (completed_at >= started_at),
  elapsed_ms REAL CHECK (elapsed_ms >= 0),
  http_status INTEGER CHECK (http_status BETWEEN 100 AND 599),
  outcome TEXT NOT NULL CHECK (outcome IN (
    'pass', 'fail', 'evaluation_error', 'policy_denied', 'scheduler_error', 'cancelled', 'superseded'
  )),
  diagnostics TEXT NOT NULL CHECK (
    CASE WHEN json_valid(diagnostics)
      THEN json_type(diagnostics) = 'array' AND json_array_length(diagnostics) <= 12
      ELSE 0
    END
  ),
  state_applied INTEGER NOT NULL CHECK (state_applied IN (0, 1))
) STRICT;

CREATE INDEX check_runs_by_endpoint ON check_runs (endpoint_id, completed_at DESC, id DESC);
CREATE INDEX check_runs_by_source ON check_runs (source, completed_at DESC, id DESC);
CREATE INDEX check_runs_by_completion ON check_runs (completed_at DESC, id DESC);
