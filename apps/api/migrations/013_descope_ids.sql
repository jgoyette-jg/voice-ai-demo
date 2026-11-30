-- Descope is the source of truth for people (docs/decisions.md, 21). Our operators table mirrors them,
-- keyed by the Descope user id (or access key id), which is mixed case.
ALTER TABLE operators DROP CONSTRAINT operators_id_check;
ALTER TABLE operators ADD CONSTRAINT operators_id_check CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
