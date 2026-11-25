-- calls is a projection of call_events. Every write goes through apps/api/src/store.ts.
CREATE TABLE calls (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  direction      text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  room_a         text NOT NULL UNIQUE,
  room_b         text NOT NULL UNIQUE,
  state          text NOT NULL DEFAULT 'queued',
  operator_id    text,
  brief          jsonb,
  bridge_attempt integer NOT NULL DEFAULT 0,
  end_reason     text,
  version        integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX calls_open ON calls (created_at) WHERE state <> 'ended';

CREATE TABLE call_events (
  seq         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id     uuid NOT NULL REFERENCES calls (id),
  -- Supplied by the producer; a retry or duplicate webhook carries the same id.
  event_id    text NOT NULL,
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  -- Rejected events are kept: they explain what the system refused to do.
  accepted    boolean NOT NULL,
  reject_reason text,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id, event_id)
);

CREATE TABLE stage_metrics (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id     uuid REFERENCES calls (id),
  run_label   text,
  direction   text NOT NULL,
  engine      text NOT NULL,
  stage       text NOT NULL,
  ms          double precision NOT NULL CHECK (ms >= 0),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
