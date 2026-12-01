-- Calls carry the name of the operator who holds them (docs/decisions.md, 21): one join here, so the
-- queue, history and live stream show names with no lookup per call. Names come from Descope via the
-- operators mirror (access.ts).
DROP VIEW call_rows;
CREATE VIEW call_rows AS
  SELECT k.*, k.created_at::text AS created_text,
         oa.job_id AS ob_job_id, oa.attempt AS ob_attempt, j.reason AS ob_reason, j.max_attempts AS ob_max_attempts,
         c.label AS ob_label, c.language AS ob_language,
         op.name AS operator_name
    FROM calls k
    LEFT JOIN outbound_attempts oa ON oa.call_id = k.id
    LEFT JOIN outbound_jobs j ON j.id = oa.job_id
    LEFT JOIN contacts c ON c.id = j.contact_id
    LEFT JOIN operators op ON op.id = k.operator_id;
