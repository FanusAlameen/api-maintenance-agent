CREATE TABLE endpoints (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
  method TEXT NOT NULL CHECK (method = 'GET'),
  expected_status INTEGER NOT NULL CHECK (expected_status BETWEEN 200 AND 599),
  max_response_time_ms INTEGER NOT NULL CHECK (max_response_time_ms BETWEEN 1 AND 60000),
  json_expectations TEXT NOT NULL CHECK (
    CASE WHEN json_valid(json_expectations) THEN json_type(json_expectations) = 'array' ELSE 0 END
  ),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
