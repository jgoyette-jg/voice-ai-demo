-- Access per org (docs/decisions.md, 21). Everything an operator can see or change belongs to one org;
-- each row that needs scoping says which, so a query filters on one indexed column.

-- Roles within an org: an operator works calls; an admin also manages packs, numbers and secrets.
ALTER TABLE operators ADD COLUMN role text NOT NULL DEFAULT 'operator' CHECK (role IN ('operator', 'admin'));

-- An external identity provider (Auth0, Descope, any OIDC issuer) names the org and the person in its own
-- terms. orgs.external_id is the provider's org or tenant id; operator_identities maps a provider's
-- subject to one of our accounts. Neither is needed with the built-in sign-in.
ALTER TABLE orgs ADD COLUMN external_id text UNIQUE;
CREATE TABLE operator_identities (
  issuer      text NOT NULL,
  subject     text NOT NULL,
  operator_id text NOT NULL REFERENCES operators (id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject)
);

-- The org a call belongs to: set with its pack pin (the pack's org), never changed after.
ALTER TABLE calls ADD COLUMN org_id text REFERENCES orgs (id);
UPDATE calls k SET org_id = p.org_id FROM packs p WHERE p.pack_id = k.pack_id AND k.org_id IS NULL;
CREATE INDEX calls_by_org ON calls (org_id, created_at DESC);

-- The view the store reads calls through gains the column (a view's * is fixed when it is created).
DROP VIEW call_rows;
CREATE VIEW call_rows AS
  SELECT k.*, k.created_at::text AS created_text,
         oa.job_id AS ob_job_id, oa.attempt AS ob_attempt, j.reason AS ob_reason, j.max_attempts AS ob_max_attempts,
         c.label AS ob_label, c.language AS ob_language
    FROM calls k
    LEFT JOIN outbound_attempts oa ON oa.call_id = k.id
    LEFT JOIN outbound_jobs j ON j.id = oa.job_id
    LEFT JOIN contacts c ON c.id = j.contact_id;

-- Outbound jobs and their contacts belong to the org that queued them.
ALTER TABLE outbound_jobs ADD COLUMN org_id text REFERENCES orgs (id);
ALTER TABLE contacts ADD COLUMN org_id text REFERENCES orgs (id);
UPDATE outbound_jobs j SET org_id = p.org_id FROM packs p WHERE p.pack_id = j.pack_id AND j.org_id IS NULL;

-- Secrets are an org's own: two orgs may each have a "claims-webhook", and neither can read the other's.
ALTER TABLE secrets ADD COLUMN org_id text REFERENCES orgs (id);
ALTER TABLE secret_access ADD COLUMN org_id text;

-- Rows from before this migration with no pack of their own used the desk pack, which was the clinic's
-- in every deployment so far (DESK_PACK defaulted to clinic). New rows always get their org when made.
UPDATE calls SET org_id = (SELECT org_id FROM packs WHERE pack_id = 'clinic') WHERE org_id IS NULL;
UPDATE outbound_jobs SET org_id = (SELECT org_id FROM packs WHERE pack_id = 'clinic') WHERE org_id IS NULL;
UPDATE contacts c SET org_id = j.org_id FROM outbound_jobs j WHERE j.contact_id = c.id AND c.org_id IS NULL;
UPDATE secrets SET org_id = (SELECT org_id FROM packs WHERE pack_id = 'clinic') WHERE org_id IS NULL;
DELETE FROM secrets WHERE org_id IS NULL; -- only possible with no clinic pack, i.e. a database with no secrets
ALTER TABLE secrets ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE secrets DROP CONSTRAINT secrets_pkey;
ALTER TABLE secrets ADD PRIMARY KEY (org_id, name);
