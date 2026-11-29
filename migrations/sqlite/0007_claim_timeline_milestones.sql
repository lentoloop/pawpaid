-- The server applies the milestone backfill and inserts the marker in one transaction.
CREATE TABLE IF NOT EXISTS claim_timeline_milestone_migration (
    id BIGINT PRIMARY KEY NOT NULL CHECK (id = 1)
);
