-- Synthetic patients for outbound calls. Phone numbers stay in this table: never in room names,
-- job metadata, logs or traces.
CREATE TABLE contacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label       text NOT NULL,
  phone       text NOT NULL,
  language    text NOT NULL CHECK (language IN ('en', 'es')),
  us_state    text,
  consent     boolean NOT NULL DEFAULT false,
  do_not_call boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE outbound_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id   uuid NOT NULL REFERENCES contacts (id),
  reason       text NOT NULL,
  -- queued, then calling (a call exists and an intake is on its way), then done, failed or blocked;
  -- an unanswered attempt goes back to queued.
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'calling', 'done', 'failed', 'blocked')),
  attempts     integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  not_before   timestamptz NOT NULL DEFAULT now(),
  call_id      uuid REFERENCES calls (id),
  -- Set once, by the one intake allowed to dial this attempt. A second intake is refused.
  dialed_at    timestamptz,
  outcome      text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbound_due ON outbound_jobs (not_before) WHERE status = 'queued';
CREATE INDEX outbound_by_call ON outbound_jobs (call_id);
