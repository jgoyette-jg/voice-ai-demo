-- Transcripts hold health details, so they are kept only for a while (docs/prd.md, Other known gaps):
-- each org keeps an ended call's transcript for `transcript_retention_days` after the call ends, then
-- it is deleted. An org admin can also delete one on request. Every read, deletion and expiry is
-- logged: who, which call, how many lines. Never the text.
ALTER TABLE orgs
  ADD COLUMN transcript_retention_days int NOT NULL DEFAULT 30
  CHECK (transcript_retention_days BETWEEN 1 AND 3650);

CREATE TABLE transcript_access (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  call_id uuid NOT NULL,
  -- The operator account that read or deleted it; 'retention' for an expiry; 'internal' without identity.
  actor   text NOT NULL,
  action  text NOT NULL CHECK (action IN ('read', 'deleted', 'expired')),
  lines   int NOT NULL,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX transcript_access_by_call ON transcript_access (call_id, at);

-- Finding expired lines walks ended calls by when they ended.
CREATE INDEX calls_ended_by_time ON calls (updated_at) WHERE state = 'ended';
