//! Claim history uses typed facts and never exposes raw provider or receipt payloads.
use crate::domain::{DispositionRequest, APPROVAL_TTL_SECS};
use chrono::{DateTime, Utc};
use contracts::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap};
use uuid::Uuid;

const LEGACY_HISTORY_SUMMARY: &str =
    "Some past activity is shown only as milestones. Dates may be approximate.";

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
            PayoutFinanceReview => (System, "Payout in progress — finance is reviewing"),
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
            amount_cents: if self.kind == HoldReleased {
                None
            } else {
                self.amount_cents
            },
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

pub(crate) fn present_events(
    mut rows: Vec<(i64, DateTime<Utc>, EventData)>,
    viewer: TimelineViewer,
) -> Vec<ClaimTimelineEvent> {
    use TimelineEventKind::*;
    // Keep storage order within a stage, including repeated payout statuses.
    rows.sort_by_key(|(_, at, data)| (*at, milestone_stage(data.kind)));
    if matches!(viewer, TimelineViewer::Finance) {
        return rows
            .into_iter()
            .map(|(_, at, data)| data.present(at, viewer))
            .collect();
    }

    // Confirm provider reports against the outcome in this transaction or an
    // earlier one. A contradictory report belongs to finance review.
    let paid: BTreeSet<_> = rows
        .iter()
        .filter(|(_, _, data)| data.kind == PayoutPaid)
        .map(|(order, _, _)| *order)
        .collect();
    let failed: BTreeSet<_> = rows
        .iter()
        .filter(|(_, _, data)| data.kind == PayoutFailed)
        .map(|(order, _, _)| *order)
        .collect();
    let mut events: Vec<ClaimTimelineEvent> = Vec::new();
    let mut on_hold = false;
    let mut outcome = None;
    for (order, at, mut data) in rows {
        match data.kind {
            HoldPlaced => on_hold = true,
            HoldReleased | ManuallyPaid | ManuallyFailed => on_hold = false,
            _ => {}
        }
        data.kind = match data.kind {
            HoldPlaced | HoldReleased | PayoutNotSent | PayoutUnknown | ProviderUnknown
            | ProviderMismatch | ProviderRefunded | ProviderReversed => PayoutFinanceReview,
            ProviderPending if on_hold => PayoutFinanceReview,
            ProviderSucceeded if !paid.contains(&order) && outcome != Some(PayoutPaid) => {
                PayoutFinanceReview
            }
            ProviderFailed if !failed.contains(&order) && outcome != Some(PayoutFailed) => {
                PayoutFinanceReview
            }
            ManuallyPaid => PayoutPaid,
            ManuallyFailed => PayoutFailed,
            kind => kind,
        };
        if matches!(data.kind, PayoutPaid | PayoutFailed) {
            outcome = Some(data.kind);
        }
        if data.kind == PayoutFinanceReview {
            if events
                .last()
                .is_some_and(|event| event.kind == PayoutFinanceReview)
            {
                continue;
            }
            data.amount_cents = None;
        }
        events.push(data.present(at, viewer));
    }
    events
}

const MILESTONE_STAGES: usize = 6;

fn milestone_stage(kind: TimelineEventKind) -> usize {
    use TimelineEventKind::*;
    match kind {
        ClaimCreated => 0,
        ClaimSubmitted => 1,
        ReservationPlaced => 2,
        ClaimApproved | ClaimRejected => 3,
        PayoutStarted => 4,
        _ => 5,
    }
}

#[derive(Default)]
pub(crate) struct RecordedMilestones {
    first_at: HashMap<TimelineEventKind, DateTime<Utc>>,
    latest_at: [Option<DateTime<Utc>>; MILESTONE_STAGES],
    backfilled: Vec<(i64, TimelineEventKind, DateTime<Utc>)>,
    live_payout_started: bool,
}

impl RecordedMilestones {
    pub(crate) fn record(
        &mut self,
        kind: TimelineEventKind,
        at: DateTime<Utc>,
        transaction_order: i64,
        event_order: i64,
    ) {
        self.first_at
            .entry(kind)
            .and_modify(|prior| *prior = (*prior).min(at))
            .or_insert(at);
        let latest = &mut self.latest_at[milestone_stage(kind)];
        *latest = (*latest).max(Some(at));
        if transaction_order == 0 && kind != TimelineEventKind::LegacyHistorySummarized {
            self.backfilled.push((event_order, kind, at));
        }
        self.live_payout_started |=
            transaction_order != 0 && kind == TimelineEventKind::PayoutStarted;
    }

    pub(crate) fn missing_payout(&self, state: PayoutState) -> Option<TimelineEventKind> {
        use TimelineEventKind::*;
        let kind = match state {
            PayoutState::PayoutPending if self.live_payout_started => return None,
            PayoutState::PayoutPending => PayoutPending,
            PayoutState::PayoutUnknown => PayoutUnknown,
            PayoutState::Paid if self.first_at.contains_key(&ManuallyPaid) => return None,
            PayoutState::Paid => PayoutPaid,
            PayoutState::PayoutFailed if self.first_at.contains_key(&ManuallyFailed) => {
                return None
            }
            PayoutState::PayoutFailed => PayoutFailed,
        };
        (!self.first_at.contains_key(&kind)).then_some(kind)
    }

    pub(crate) fn missing(
        &self,
        facts: MilestoneFacts,
        last_payout_activity: Option<DateTime<Utc>>,
        now: DateTime<Utc>,
        events: &mut Vec<PendingEvent>,
        corrections: &mut Vec<(i64, DateTime<Utc>)>,
    ) {
        use TimelineEventKind::*;
        let id = facts.claim.id;
        let amount = Some(facts.claim.amount_cents);
        let before = events.len();
        let mut add = |kind, occurred_at, amount_cents| {
            if !self.first_at.contains_key(&kind) {
                events.push(PendingEvent {
                    claim_id: id,
                    occurred_at,
                    data: EventData::new(kind, amount_cents, None),
                });
            }
        };
        let approved_at = facts.approval.as_ref().and_then(|approval| {
            let time = approval.expires_at.checked_sub(APPROVAL_TTL_SECS)?;
            DateTime::from_timestamp(time, 0)
        });
        let payout_at = last_payout_activity.max(facts.requested_at);
        // For undated milestones, use the earliest evidence they already existed.
        // Fall back to the time the ledger was observed.
        let reservation_at = [
            ClaimSubmitted,
            ClaimApproved,
            ClaimRejected,
            ReservationReleased,
            ReservationSettled,
            PayoutStarted,
            PayoutPending,
            PayoutUnknown,
            PayoutPaid,
            PayoutFailed,
            ManuallyPaid,
            ManuallyFailed,
        ]
        .iter()
        .filter_map(|kind| self.first_at.get(kind).copied())
        .chain(approved_at)
        .chain(facts.requested_at)
        .chain(payout_at)
        .min()
        .unwrap_or(now);
        let created_at = self.first_at.values().copied().min().unwrap_or(now);
        add(ClaimCreated, created_at.min(reservation_at), None);
        if facts.submitted {
            add(ReservationPlaced, reservation_at, amount);
        }
        if let Some(approval) = facts.approval {
            add(
                ClaimApproved,
                approved_at.unwrap_or(now),
                Some(approval.amount_cents),
            );
        }
        if facts.claim.state == ClaimState::Rejected {
            add(ClaimRejected, now, amount);
        }
        if let Some(at) = facts.requested_at {
            add(PayoutStarted, at, amount);
        }
        if let Some(kind) = facts.payout.and_then(|state| self.missing_payout(state)) {
            add(kind, payout_at.unwrap_or(now), amount);
        }
        self.clamp_backfilled_times(&mut events[before..], corrections);
        if events.len() > before && !self.first_at.contains_key(&LegacyHistorySummarized) {
            events.push(PendingEvent {
                claim_id: id,
                occurred_at: now,
                data: EventData::new(LegacyHistorySummarized, None, None),
            });
        }
    }

    fn clamp_backfilled_times(
        &self,
        missing: &mut [PendingEvent],
        corrections: &mut Vec<(i64, DateTime<Utc>)>,
    ) {
        // A ledger timestamp at the start of a second can tie its predecessor
        // within that second. The API orders those ties by stage.
        let mut predecessor = None;
        for (stage, mut latest) in self.latest_at.into_iter().enumerate() {
            for &(order, kind, at) in &self.backfilled {
                if milestone_stage(kind) == stage {
                    if let Some(floor) = predecessor.filter(|floor| *floor > at) {
                        corrections.push((order, floor));
                        latest = latest.max(Some(floor));
                    }
                }
            }
            for event in missing
                .iter_mut()
                .filter(|event| milestone_stage(event.data.kind) == stage)
            {
                event.occurred_at = event
                    .occurred_at
                    .max(predecessor.unwrap_or(event.occurred_at));
                latest = latest.max(Some(event.occurred_at));
            }
            predecessor = predecessor.max(latest);
        }
    }
}

pub(crate) struct MilestoneFacts {
    pub claim: Claim,
    pub submitted: bool,
    pub approval: Option<Approval>,
    pub requested_at: Option<DateTime<Utc>>,
    pub payout: Option<PayoutState>,
}
