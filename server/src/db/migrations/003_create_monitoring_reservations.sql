ALTER TABLE endpoints ADD COLUMN last_reserved_check_sequence INTEGER NOT NULL DEFAULT 0
  CHECK (last_reserved_check_sequence >= 0);

UPDATE endpoints SET last_reserved_check_sequence = max(last_applied_check_sequence, coalesce((
  SELECT max(check_sequence)
  FROM check_runs
  WHERE source = 'external' AND endpoint_id = endpoints.id AND monitor_revision = endpoints.monitor_revision
), 0));

DROP TRIGGER endpoints_refresh_monitor_revision;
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
    last_applied_check_sequence = 0,
    last_reserved_check_sequence = 0
  WHERE id = NEW.id;
END;

CREATE TABLE monitoring_demo_schedule (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  monitor_id TEXT NOT NULL UNIQUE,
  monitor_revision INTEGER NOT NULL CHECK (monitor_revision >= 1),
  next_check_at TEXT NOT NULL,
  last_reserved_check_sequence INTEGER NOT NULL CHECK (last_reserved_check_sequence >= 0)
) STRICT;

INSERT INTO monitoring_demo_schedule
  (singleton_id, monitor_id, monitor_revision, next_check_at, last_reserved_check_sequence)
SELECT 1, fixture.id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), coalesce((
  SELECT max(check_sequence)
  FROM check_runs
  WHERE source = 'demo' AND endpoint_id = fixture.id AND monitor_revision = 1
), 0)
FROM (SELECT 'e0d42712-99df-4a91-8db7-86c02a253e45' AS id) AS fixture;

-- A committed observation consumes its sequence even when it was recorded without a claim.
CREATE TRIGGER check_runs_sync_external_sequence
AFTER INSERT ON check_runs WHEN NEW.source = 'external'
BEGIN
  UPDATE endpoints SET last_reserved_check_sequence = NEW.check_sequence
  WHERE id = NEW.endpoint_id AND enabled = 1 AND monitor_revision = NEW.monitor_revision
    AND last_reserved_check_sequence < NEW.check_sequence;
END;

CREATE TRIGGER check_runs_sync_demo_sequence
AFTER INSERT ON check_runs WHEN NEW.source = 'demo'
BEGIN
  UPDATE monitoring_demo_schedule SET last_reserved_check_sequence = NEW.check_sequence
  WHERE monitor_id = NEW.endpoint_id AND monitor_revision = NEW.monitor_revision
    AND last_reserved_check_sequence < NEW.check_sequence;
END;

CREATE TABLE monitoring_reservations (
  source TEXT NOT NULL CHECK (source IN ('external', 'demo')),
  monitor_id TEXT NOT NULL,
  monitor_revision INTEGER NOT NULL CHECK (monitor_revision >= 1),
  check_sequence INTEGER NOT NULL CHECK (check_sequence >= 1),
  run_id TEXT NOT NULL UNIQUE,
  owner_token TEXT NOT NULL UNIQUE,
  process_token TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > reserved_at),
  endpoint_name TEXT NOT NULL,
  PRIMARY KEY (source, monitor_id)
) STRICT;

CREATE INDEX monitoring_reservations_by_expiry
  ON monitoring_reservations (expires_at, source, monitor_id);

-- A claimed sequence and its reserved run ID must continue to identify the same observation.
CREATE TRIGGER check_runs_guard_reservation_identity
BEFORE INSERT ON check_runs
WHEN EXISTS (
  SELECT 1 FROM monitoring_reservations AS claim
  WHERE claim.source = NEW.source AND claim.monitor_id = NEW.endpoint_id
    AND claim.monitor_revision = NEW.monitor_revision AND claim.check_sequence = NEW.check_sequence
    AND claim.run_id <> NEW.id
) OR EXISTS (
  SELECT 1 FROM monitoring_reservations AS claim
  WHERE claim.run_id = NEW.id AND (
    claim.source <> NEW.source OR claim.monitor_id <> NEW.endpoint_id
    OR claim.monitor_revision <> NEW.monitor_revision OR claim.check_sequence <> NEW.check_sequence
  )
)
BEGIN
  SELECT RAISE(ABORT, 'Check run conflicts with an active monitoring reservation');
END;
