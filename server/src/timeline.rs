//! Claim history uses typed facts and never exposes raw provider or receipt payloads.
use crate::domain::{DispositionRequest, Ledger, APPROVAL_TTL_SECS};
use chrono::{DateTime, Utc};
use contracts::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

const LEGACY_HISTORY_SUMMARY: &str =
    "This claim was created before the timeline feature. Only major milestones are shown.";

#[derive(Debug, Clone, Copy)]
pub enum TimelineViewer {
    Finance,
    Claimant(ClaimantId),
}

#[derive(Debug, Clone)]
pub(crate) struct PendingEvent {
    pub claim_id: ClaimId,
    pub occurred_at: DateTime<Utc>,
    pub data: EventData,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct EventData {
    id: Uuid,
    pub(crate) kind: TimelineEventKind,
    amount_cents: Option<Cents>,
    internal_note: Option<String>,
}

impl PendingEvent {
    pub fn new(
        claim_id: ClaimId,
        kind: TimelineEventKind,
        amount_cents: Option<Cents>,
        internal_note: Option<String>,
    ) -> Self {
        Self {
            claim_id,
            occurred_at: Utc::now(),
            data: EventData::new(kind, amount_cents, internal_note),
        }
    }
}

impl EventData {
    fn new(
        kind: TimelineEventKind,
        amount_cents: Option<Cents>,
        internal_note: Option<String>,
    ) -> Self {
        Self {
            id: Uuid::new_v4(),
            kind,
            amount_cents,
            internal_note,
        }
    }

    pub fn present(self, occurred_at: DateTime<Utc>, viewer: TimelineViewer) -> ClaimTimelineEvent {
        use TimelineActorRole::{Claimant, Finance, Provider, System};
        use TimelineEventKind::*;
        let (actor_role, summary) = match self.kind {
            ClaimCreated => (Claimant, "Claim created"),
            ClaimNeedsInfo => (System, "More information needed"),
            ClaimSubmitted => (Claimant, "Claim submitted"),
            ClaimDuplicateBlocked => (System, "Duplicate claim blocked"),
            ClaimOverBudget => (System, "Claim exceeds the clinic estimate"),
            ClaimApproved => (Finance, "Claim approved"),
            ClaimRejected => (Finance, "Claim rejected"),
            ReservationPlaced => (System, "Funds reserved"),
            ReservationReleased => (System, "Reserved funds released"),
            ReservationSettled => (System, "Reserved funds applied to payout"),
            PayoutPending => (System, "Payout is pending"),
            LegacyHistorySummarized => (System, LEGACY_HISTORY_SUMMARY),
            PayoutStarted => (Finance, "Payout initiated"),
            PayoutNotSent => (System, "Payout could not be sent"),
            PayoutUnknown => (System, "Payout status unknown"),
            PayoutPaid => (System, "Payout recorded as paid"),
            PayoutFailed => (System, "Payout recorded as failed"),
            ProviderPending => (Provider, "Provider reported a pending payout"),
            ProviderSucceeded => (Provider, "Provider confirmed the payout"),
            ProviderFailed => (Provider, "Provider reported a failed payout"),
            ProviderRefunded => (Provider, "Provider reported a refund"),
            ProviderReversed => (Provider, "Provider reported a reversal"),
            ProviderUnknown => (Provider, "Provider reported an unknown status"),
            ProviderMismatch => (System, "Provider details could not be matched"),
            HoldPlaced => (System, "Payout placed on hold for review"),
            HoldReleased => (Finance, "Finance cleared the payout hold"),
            ManuallyPaid => (Finance, "Finance manually recorded the payout as paid"),
            ManuallyFailed => (Finance, "Finance manually recorded the payout as failed"),
        };
        ClaimTimelineEvent {
            id: self.id.to_string(),
            occurred_at,
            kind: self.kind,
            actor_role,
            summary: summary.into(),
            amount_cents: self.amount_cents,
            internal_note: match viewer {
                TimelineViewer::Finance => self.internal_note,
                TimelineViewer::Claimant(_) => None,
            },
        }
    }
}

pub(crate) fn provider_event(status: &str) -> Option<TimelineEventKind> {
    use TimelineEventKind::*;
    match status {
        "Pending" => Some(ProviderPending),
        "Succeeded" => Some(ProviderSucceeded),
        "Failed" => Some(ProviderFailed),
        "Refunded" => Some(ProviderRefunded),
        "Reversed" => Some(ProviderReversed),
        "Unknown" => Some(ProviderUnknown),
        "Mismatch" => Some(ProviderMismatch),
        _ => None,
    }
}

pub(crate) fn disposition_event(request: &DispositionRequest) -> TimelineEventKind {
    use TimelineEventKind::*;
    if request.paid_adjustment_cents > 0 {
        ManuallyPaid
    } else if request.reserved_adjustment_cents < 0 {
        ManuallyFailed
    } else {
        HoldReleased
    }
}

impl EventData {
    pub(crate) fn was_imported(&self, occurred_at: DateTime<Utc>, batch_size: usize) -> bool {
        use TimelineEventKind::*;
        // v3 imports used custom UUIDs. v1 and v2 used live-style UUIDs, but
        // imported all their second-precision rows together at first startup.
        self.id.get_version_num() == 8
            || (occurred_at.timestamp_subsec_nanos() == 0
                && match self.kind {
                    // A lone legacy approval and a first live approval on the
                    // exact second have the same shape. Keep that milestone.
                    ClaimApproved => batch_size > 1,
                    PayoutStarted | PayoutUnknown | ProviderPending | ProviderSucceeded
                    | ProviderFailed | ProviderRefunded | ProviderReversed | ProviderUnknown
                    | ProviderMismatch | HoldReleased | ManuallyPaid | ManuallyFailed => true,
                    _ => false,
                })
    }
}

pub(crate) fn record_payout_activity(
    latest: &mut BTreeMap<ClaimId, DateTime<Utc>>,
    id: ClaimId,
    at: i64,
) {
    if let Some(at) = DateTime::from_timestamp(at, 0) {
        let prior = latest.entry(id).or_insert(at);
        *prior = (*prior).max(at);
    }
}

pub(crate) fn legacy_milestones(
    ledger: &Ledger,
    live: &BTreeMap<ClaimId, Vec<TimelineEventKind>>,
    mut latest: BTreeMap<ClaimId, DateTime<Utc>>,
    summarized_at: DateTime<Utc>,
) -> Vec<PendingEvent> {
    use TimelineEventKind::*;
    for evidence in ledger.evidence.values() {
        let (id, at) = if evidence["kind"] == "finance-disposition" {
            (&evidence["facts"]["claim_id"], evidence["at"].as_i64())
        } else {
            (&evidence["claim_id"], evidence["observed_at"].as_i64())
        };
        if let (Ok(id), Some(at)) = (serde_json::from_value(id.clone()), at) {
            record_payout_activity(&mut latest, id, at);
        }
    }

    let mut milestones = Vec::new();
    for claim in ledger.claims.values() {
        let live = live.get(&claim.id).map_or(&[][..], Vec::as_slice);
        if live.contains(&ClaimCreated) {
            continue;
        }
        let mut add = |kind, time: Option<DateTime<Utc>>, amount_cents| {
            if let Some(occurred_at) = time.filter(|_| !live.contains(&kind)) {
                milestones.push(PendingEvent {
                    claim_id: claim.id,
                    occurred_at,
                    data: EventData::new(kind, amount_cents, None),
                });
            }
        };
        // Legacy creation, submission and rejection have no stored timestamps.
        if let Some(approval) = ledger.approvals.get(&claim.id) {
            let at = approval
                .expires_at
                .checked_sub(APPROVAL_TTL_SECS)
                .and_then(|at| DateTime::from_timestamp(at, 0));
            add(ClaimApproved, at, Some(approval.amount_cents));
        }
        let requested_at = ledger
            .requests
            .get(&claim.id)
            .and_then(|request| DateTime::from_timestamp(request.first_attempt_at, 0));
        add(PayoutStarted, requested_at, Some(claim.amount_cents));
        if let Some(payout) = ledger
            .payouts
            .get(&claim.id)
            .filter(|_| !live.contains(&PayoutStarted))
        {
            let kind = match payout.state {
                PayoutState::PayoutPending => PayoutPending,
                PayoutState::PayoutUnknown => PayoutUnknown,
                PayoutState::Paid if live.contains(&ManuallyPaid) => ManuallyPaid,
                PayoutState::Paid => PayoutPaid,
                PayoutState::PayoutFailed if live.contains(&ManuallyFailed) => ManuallyFailed,
                PayoutState::PayoutFailed => PayoutFailed,
            };
            let last_activity = latest.get(&claim.id).copied().max(requested_at);
            add(kind, last_activity, Some(claim.amount_cents));
        }
        add(LegacyHistorySummarized, Some(summarized_at), None);
    }
    milestones
}
