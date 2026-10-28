ALTER TABLE index_runs ADD COLUMN options_json TEXT;
ALTER TABLE index_runs ADD COLUMN pause_requested INTEGER NOT NULL DEFAULT 0;
