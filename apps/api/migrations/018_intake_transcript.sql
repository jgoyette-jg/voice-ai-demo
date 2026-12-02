-- The AI intake's conversation is kept too (docs/prd.md, Other known gaps): its own turns as speaker
-- 'ai', the caller's turns during intake as 'caller', each with caption id `intake:<n>`. Same table,
-- so the same retention, deletion and access log (017) cover it.
ALTER TABLE transcript_lines DROP CONSTRAINT transcript_lines_speaker_check;
ALTER TABLE transcript_lines ADD CONSTRAINT transcript_lines_speaker_check CHECK (speaker IN ('caller', 'operator', 'ai'));
