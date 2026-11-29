-- History and audit screens (docs/ui-spec.json, newApi). Calls are kept forever already; this adds
-- what the screens need to read them without replaying every event.

-- The latest accepted offer: when the caller started waiting for a person, and how many times they have.
-- Projected from call_events (type person_requested) like every other column of calls.
ALTER TABLE calls ADD COLUMN offered_at timestamptz;
ALTER TABLE calls ADD COLUMN offer_round integer NOT NULL DEFAULT 0;
UPDATE calls k SET offered_at = e.at, offer_round = e.n
  FROM (SELECT call_id, max(occurred_at) AS at, count(*)::int AS n FROM call_events
         WHERE type = 'person_requested' AND accepted GROUP BY call_id) e
 WHERE e.call_id = k.id;

CREATE INDEX calls_history ON calls (created_at DESC, id DESC);

-- Every call an outbound job placed, one row per attempt. outbound_jobs.call_id only holds the latest.
CREATE TABLE outbound_attempts (
  call_id  uuid PRIMARY KEY REFERENCES calls (id),
  job_id   uuid NOT NULL REFERENCES outbound_jobs (id),
  attempt  integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbound_attempts_by_job ON outbound_attempts (job_id, attempt);
INSERT INTO outbound_attempts (call_id, job_id, attempt)
  SELECT call_id, id, attempts FROM outbound_jobs WHERE call_id IS NOT NULL ON CONFLICT DO NOTHING;

-- Staff marking a callback request done. Keyed by the callback_requested event; no phone here.
CREATE TABLE callback_status (
  call_event_seq bigint PRIMARY KEY REFERENCES call_events (seq),
  done_at        timestamptz NOT NULL DEFAULT now()
);

-- What every read of a call returns: the call, and the outbound job attempt that placed it, if any.
-- No phone number: contacts.phone is never selected. k.* is fixed when the view is made: a migration
-- that adds a column to calls recreates this view.
CREATE VIEW call_rows AS
  SELECT k.*, k.created_at::text AS created_text,
         oa.job_id AS ob_job_id, oa.attempt AS ob_attempt, j.reason AS ob_reason, j.max_attempts AS ob_max_attempts,
         c.label AS ob_label, c.language AS ob_language
    FROM calls k
    LEFT JOIN outbound_attempts oa ON oa.call_id = k.id
    LEFT JOIN outbound_jobs j ON j.id = oa.job_id
    LEFT JOIN contacts c ON c.id = j.contact_id;
