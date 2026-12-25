ALTER TABLE digest_runs RENAME TO digest_runs_legacy;

CREATE TABLE digest_runs (
  run_date TEXT NOT NULL,
  run_type TEXT NOT NULL CHECK (run_type IN ('scheduled', 'manual')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (run_date, run_type)
);

-- Existing entries came from the automatic endpoint before run types existed.
INSERT INTO digest_runs (run_date, run_type, created_at)
SELECT run_date, 'scheduled', created_at FROM digest_runs_legacy;

DROP TABLE digest_runs_legacy;
