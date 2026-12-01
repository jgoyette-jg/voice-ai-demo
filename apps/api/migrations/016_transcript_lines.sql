-- What was said on an interpreted call: each finished caption line, as the operator saw it. Interim
-- (still-changing) lines are not kept. `caption_id` is `${attempt}:${n}`: a source line and its
-- translation, blocked or flag line share it. The text can hold health details: the data is synthetic
-- today, and real calls need a retention rule before this table holds them.
CREATE TABLE transcript_lines (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id     uuid NOT NULL REFERENCES calls (id),
  caption_id  text NOT NULL,
  speaker     text NOT NULL CHECK (speaker IN ('caller', 'operator')),
  kind        text NOT NULL CHECK (kind IN ('source', 'translation', 'blocked', 'flag')),
  language    text NOT NULL,
  text        text NOT NULL,
  voice       int,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transcript_lines_by_call ON transcript_lines (call_id, id);
