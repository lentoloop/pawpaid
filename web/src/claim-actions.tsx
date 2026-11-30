import { useRef, useState } from "react";
import { z } from "zod";
import { ApiFailure, dollars, request, responseSchema, type Budgets, type ClaimResponse } from "./api";
import { t, text } from "./i18n";

type ClaimActionProps = {
  record: ClaimResponse;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  show: (record: ClaimResponse) => void;
};

function actionError(cause: unknown) {
  if (cause instanceof ApiFailure && text(cause.code) !== cause.code) return cause.code;
  return "UNAVAILABLE";
}

export function RejectClaim({ record, busy, setBusy, show }: ClaimActionProps) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  return (
    <section className="panel">
      <span className="rail" aria-hidden="true" />
      <div className="panel-body">
        <h2>{t("claims.reject")}</h2>
        <form className="form" onSubmit={event => {
          event.preventDefault();
          if (busy || !reason.trim()) return;
          setBusy(true);
          setError("");
          void request(`/claims/${record.claim.id}/reject`, responseSchema, { reason: reason.trim() })
            .then(show)
            .catch(cause => setError(actionError(cause)))
            .finally(() => setBusy(false));
        }}>
          <div className="field">
            <label htmlFor="rejection-reason">{t("claims.rejection-reason")}</label>
            <textarea id="rejection-reason" rows={3} required maxLength={2000}
              value={reason} onChange={event => setReason(event.target.value)} disabled={busy} />
          </div>
          {error && <p role="alert">{text(error)}</p>}
          <div className="actions">
            <button className="btn" type="submit" disabled={busy || !reason.trim()}>
              {t("claims.reject")}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}

const dispositionAction = z.enum(["clear", "paid", "release"]);
type Budget = Budgets["budget_lines"][number];

function DispositionAmounts({ before, after, preview }: { before: Budget; after: Budget; preview?: boolean }) {
  const available = (budget: Budget) => budget.approved_cents - budget.reserved_cents - budget.paid_cents;
  const rows: [string, number, number][] = [
    [text("Reserved"), before.reserved_cents, after.reserved_cents],
    [text("Paid"), before.paid_cents, after.paid_cents],
    [text("Available"), available(before), available(after)],
  ];
  return (
    <div className="table-wrap">
      <table>
        <caption>{t(preview ? "claims.disposition-estimate" : "claims.disposition-amounts")}</caption>
        <thead><tr><th scope="col">{t("claims.budget-amount")}</th><th scope="col">{t("claims.before")}</th><th scope="col">{t("claims.after")}</th></tr></thead>
        <tbody>
          {rows.map(([label, previous, next]) => (
            <tr key={label}><th scope="row">{label}</th><td>{dollars(previous)}</td><td>{dollars(next)}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ResolvePayoutHold({ record, budget, busy, setBusy, show }: ClaimActionProps & { budget?: Budget }) {
  const [reason, setReason] = useState("");
  const [action, setAction] = useState<z.infer<typeof dispositionAction>>("clear");
  const [error, setError] = useState("");
  const lastRequest = useRef<{ reason: string; action: typeof action; id: string } | null>(null);
  const amount = record.claim.amount_cents;
  const reservedChange = action === "clear" ? 0 : -amount;
  const paidChange = action === "paid" ? amount : 0;
  const canSettle = record.payout?.state === "PayoutPending" || record.payout?.state === "PayoutUnknown";
  const saved = record.disposition_amounts;
  const validReason = reason.trim() !== "" && new TextEncoder().encode(reason.trim()).length <= 2000;
  return (
    <section className="panel">
      <span className="rail" aria-hidden="true" />
      <div className="panel-body">
        {record.reconciliation_required && <>
          <h2>{t("claims.resolve-hold")}</h2>
          <form className="form" onSubmit={event => {
            event.preventDefault();
            if (busy || !validReason || (!canSettle && action !== "clear")) return;
            const trimmedReason = reason.trim();
            if (lastRequest.current?.reason !== trimmedReason || lastRequest.current.action !== action) {
              lastRequest.current = { reason: trimmedReason, action, id: crypto.randomUUID() };
            }
            setBusy(true);
            setError("");
            void request(`/claims/${record.claim.id}/disposition`, responseSchema, {
              disposition_id: lastRequest.current.id,
              reason: trimmedReason,
              reserved_adjustment_cents: reservedChange,
              paid_adjustment_cents: paidChange,
            }).then(result => {
              lastRequest.current = null;
              setReason("");
              setAction("clear");
              show(result);
            }).catch(cause => setError(actionError(cause))).finally(() => setBusy(false));
          }}>
            <div className="field">
              <label htmlFor="disposition-action">{t("claims.disposition-action")}</label>
              <select id="disposition-action" value={action} disabled={busy} onChange={event => {
                setAction(dispositionAction.parse(event.target.value));
              }}>
                <option value="clear">{t("claims.clear-hold")}</option>
                <option value="paid" disabled={!canSettle}>{t("claims.mark-paid")}</option>
                <option value="release" disabled={!canSettle}>{t("claims.release-reservation")}</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="disposition-reason">{t("claims.disposition-reason")}</label>
              <textarea id="disposition-reason" rows={3} required maxLength={2000}
                value={reason} onChange={event => setReason(event.target.value)} disabled={busy} />
              {reason.trim() && !validReason && <p role="alert">{t("claims.reason-too-long")}</p>}
            </div>
            {budget && <DispositionAmounts preview before={budget} after={{
              ...budget,
              reserved_cents: budget.reserved_cents + reservedChange,
              paid_cents: budget.paid_cents + paidChange,
            }} />}
            {error && <p role="alert">{text(error)}</p>}
            <div className="actions">
              <button className="btn btn-primary" type="submit" disabled={busy || !validReason}>
                {t("claims.save-disposition")}
              </button>
            </div>
          </form>
        </>}
        {saved && <>
          <h2 role="status">{t("claims.disposition-saved")}</h2>
          <DispositionAmounts before={saved.before} after={saved.after} />
        </>}
      </div>
    </section>
  );
}
