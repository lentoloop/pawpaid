CREATE TABLE IF NOT EXISTS claim_timeline (
    transaction_order BIGINT NOT NULL,
    event_order BIGINT NOT NULL,
    claim_id TEXT NOT NULL REFERENCES claims(id),
    occurred_at TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (transaction_order, event_order)
);
CREATE INDEX IF NOT EXISTS claim_timeline_by_claim
    ON claim_timeline (claim_id, occurred_at, transaction_order, event_order);
