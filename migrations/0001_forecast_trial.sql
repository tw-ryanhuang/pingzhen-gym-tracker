CREATE TABLE IF NOT EXISTS forecast_trial (
  issue_ms INTEGER PRIMARY KEY,
  local_date TEXT NOT NULL,
  target_minute INTEGER NOT NULL,
  historical REAL NOT NULL,
  candidate REAL,
  mode TEXT NOT NULL,
  actual REAL,
  confidence REAL,
  confidence_n INTEGER NOT NULL,
  rolled_back INTEGER NOT NULL
);
