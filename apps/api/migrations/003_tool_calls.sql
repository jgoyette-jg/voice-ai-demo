-- Every tool call the model attempted, allowed or not. Argument names only: values can hold health details.
CREATE TABLE tool_calls (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id     uuid NOT NULL REFERENCES calls (id),
  tool        text NOT NULL,
  arg_names   text[] NOT NULL,
  ok          boolean NOT NULL,
  reason      text,
  duration_ms double precision NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tool_calls_by_call ON tool_calls (call_id, recorded_at);
