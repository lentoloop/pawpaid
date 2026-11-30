DROP TRIGGER IF EXISTS claim_timeline_track_claims_insert;
DROP TRIGGER IF EXISTS claim_timeline_track_claims_update;
DROP TRIGGER IF EXISTS claim_timeline_track_approvals_insert;
DROP TRIGGER IF EXISTS claim_timeline_track_approvals_update;
DROP TRIGGER IF EXISTS claim_timeline_track_payouts_insert;
DROP TRIGGER IF EXISTS claim_timeline_track_payouts_update;
DROP TRIGGER IF EXISTS claim_timeline_track_provider_evidence_insert;
DROP TRIGGER IF EXISTS claim_timeline_track_provider_evidence_update;
DROP TRIGGER IF EXISTS claim_timeline_track_payout_events_insert;
DROP TRIGGER IF EXISTS claim_timeline_track_payout_events_update;
DROP TABLE claim_timeline_ledger_changes;

-- Remove only synthetic status notices written by the retired reconciliation.
DELETE FROM claim_timeline
WHERE transaction_order = 0 AND instr(payload, '"kind":"legacy_status_updated"') > 0;
