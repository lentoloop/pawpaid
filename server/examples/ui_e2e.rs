//! Loopback-only browser test host with the real API, judge policy, Postgres, and test PayPal adapter.
use contracts::*;
use receipt_roots_server::{
    adapters::{ManualInput, MockPayPal, MockPayoutFixture},
    domain::{Command, BUDGET_ID, CLAIMANT_ID, EVENT_ID, PAYEE_ID},
    policy,
    storage::{PostgresStore, Storage},
    Service,
};
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let url = std::env::var("TEST_DATABASE_URL").expect("local TEST_DATABASE_URL required");
    let parsed: reqwest::Url = url.parse().unwrap();
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    let storage = Arc::new(PostgresStore::connect(&url).await.unwrap());
    storage
        .execute(Command::ConfigureRecipient("clinic@example.invalid".into()))
        .await
        .unwrap();
    storage
        .execute(Command::ConfigureSandbox(true))
        .await
        .unwrap();
    let service = Arc::new(Service {
        storage,
        paypal: Arc::new(MockPayPal::new(MockPayoutFixture::Success)),
        extractor: Arc::new(ManualInput),
        finance_token: "ui-e2e-synthetic-finance".into(),
    });
    if std::env::var_os("UI_E2E_SEED_HOLD").is_some() {
        let id = ClaimId::new();
        let now = chrono::Utc::now().timestamp();
        let amount = Cents::try_from(750).unwrap();
        service
            .claim(Command::Create {
                id,
                request: CreateClaimRequest {
                    event_id: EVENT_ID,
                    budget_line_id: BUDGET_ID,
                    claimant_id: CLAIMANT_ID,
                    receipt_text: format!("Synthetic held invoice {id}"),
                },
            })
            .await
            .unwrap();
        service
            .claim(Command::Submit {
                id,
                request: SubmitClaimRequest {
                    fields: ReceiptFields {
                        merchant: Some(format!("Synthetic clinic {id}")),
                        date: chrono::NaiveDate::from_ymd_opt(2026, 11, 12),
                        total_cents: Some(amount),
                        currency: Some(Currency::USD),
                        uncertain: vec![],
                    },
                    items: vec![ReceiptItem {
                        quantity: 1,
                        unit_cents: amount,
                    }],
                },
            })
            .await
            .unwrap();
        service
            .claim(Command::Approve {
                approval_id: ApprovalId::new(),
                id,
                payee_id: PAYEE_ID,
                now,
            })
            .await
            .unwrap();
        service.payout(id, now).await.unwrap();
        service.claim(Command::NotSent(id)).await.unwrap();
        println!("UI_E2E_HOLD={id}");
    }
    let app = policy::router_with_proxy(
        service,
        "ui-e2e-claimant".into(),
        "ui-e2e-finance".into(),
        true,
    );
    let listener = tokio::net::TcpListener::bind((
        "127.0.0.1",
        std::env::var("UI_E2E_API_PORT").map_or(0, |port| port.parse::<u16>().unwrap()),
    ))
    .await
    .unwrap();
    println!("UI_E2E_ADDR={}", listener.local_addr().unwrap());
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .unwrap();
}
