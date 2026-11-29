import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { dollars, request, timelineSchema, type ClaimResponse, type ClaimTimelineEvents } from "./api";
import { dictionaries, type Key, type Locale } from "./i18n";

const actorLabel = {
  claimant: "timeline.role_claimant",
  finance: "01-budget.finance",
  provider: "timeline.role_provider",
  system: "timeline.role_system",
} satisfies Record<ClaimTimelineEvents[number]["actor_role"], Key>;

type TimelineState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; events: ClaimTimelineEvents };

export function ClaimTimeline({ host, record, locale }: {
  host: Element;
  record: ClaimResponse;
  locale: Locale;
}) {
  const [state, setState] = useState<TimelineState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ status: "loading" });
    void request(`/claims/${record.claim.id}/timeline`, timelineSchema).then(
      ({ events }) => { if (current) setState({ status: "ready", events }); },
      () => { if (current) setState({ status: "error" }); },
    );
    return () => { current = false; };
  }, [record, attempt]);

  const labels = dictionaries[locale];
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  return createPortal(
    <section className="panel claim-timeline" aria-labelledby="claim-timeline-title">
      <span className="rail" aria-hidden="true" />
      <div className="panel-body">
        <h2 id="claim-timeline-title">{labels["timeline.heading"]}</h2>
        {state.status === "loading" && <p role="status">{labels["timeline.loading"]}</p>}
        {state.status === "error" && (
          <div className="claim-timeline-error">
            <p role="alert">{labels["timeline.error"]}</p>
            <button type="button" className="btn" onClick={() => setAttempt(attempt + 1)}>
              {labels["timeline.retry"]}
            </button>
          </div>
        )}
        {state.status === "ready" && (state.events.length === 0 ? (
          <p role="status">{labels["timeline.empty"]}</p>
        ) : (
          <ol className="claim-timeline-events" role="list">
            {state.events.map(event => (
              <li key={event.id}>
                <div className="claim-timeline-event">
                  <div>
                    <h3>{labels[`timeline.${event.kind}`]}</h3>
                    <p className="claim-timeline-meta">
                      <time dateTime={event.occurred_at}>{date.format(new Date(event.occurred_at))}</time>
                      <span>{labels[actorLabel[event.actor_role]]}</span>
                    </p>
                  </div>
                  {event.amount_cents !== null && <p className="claim-timeline-amount">{dollars(event.amount_cents)}</p>}
                </div>
                {event.internal_note !== undefined && (
                  <dl className="claim-timeline-note">
                    <dt>{labels["timeline.internal_note"]}</dt>
                    <dd data-literal>{event.internal_note}</dd>
                  </dl>
                )}
              </li>
            ))}
          </ol>
        ))}
      </div>
    </section>,
    host,
  );
}
