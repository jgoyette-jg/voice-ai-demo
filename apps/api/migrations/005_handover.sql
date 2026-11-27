-- Planned interpreter handover (docs/scaling.md): a standby attempt beside the active one, and the
-- highest attempt ever issued, so a cancelled attempt's number is never handed out again.
ALTER TABLE calls ADD COLUMN pending_attempt integer;
ALTER TABLE calls ADD COLUMN last_attempt integer NOT NULL DEFAULT 0;
UPDATE calls SET last_attempt = bridge_attempt;
