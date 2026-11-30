-- One identity provider, the desk's own sign-in (docs/decisions.md, 21). The OIDC mapping from 011 is
-- removed until a provider is chosen; switching adds what that provider needs.
DROP TABLE operator_identities;
ALTER TABLE orgs DROP COLUMN external_id;
