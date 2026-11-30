DROP TRIGGER IF EXISTS claim_timeline_track_claim ON claims;
DROP TRIGGER IF EXISTS claim_timeline_track_approval ON approvals;
DROP TRIGGER IF EXISTS claim_timeline_track_payout ON payouts;
DROP TRIGGER IF EXISTS claim_timeline_track_provider_evidence ON provider_evidence;
DROP TRIGGER IF EXISTS claim_timeline_track_payout_event ON payout_events;
DROP FUNCTION IF EXISTS claim_timeline_track_ledger_change();
DROP TABLE claim_timeline_ledger_changes;

-- Remove only synthetic status notices written by the retired reconciliation.
DELETE FROM claim_timeline
WHERE transaction_order = 0 AND strpos(payload, '"kind":"legacy_status_updated"') > 0;
