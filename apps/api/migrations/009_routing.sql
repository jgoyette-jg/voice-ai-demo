-- Packs per call (docs/decisions.md, 19): the dialed number picks the pack, an outbound job names its
-- own, and a pack takes calls only once its eval has passed.

-- When a pack was enabled, and the version whose eval passed. NULL: it takes no calls (no route, no
-- outbound job may name it) until it is.
ALTER TABLE packs ADD COLUMN enabled_at timestamptz;
ALTER TABLE packs ADD COLUMN enabled_version integer;
-- The clinic was measured before this gate existed (eval:interp, 24 of 24 sentences intact).
UPDATE packs SET enabled_at = now(), enabled_version = active_version WHERE pack_id = 'clinic';

-- One row per eval run of a pack version, posted by `pnpm eval:pack`.
CREATE TABLE pack_evals (
  id         bigserial PRIMARY KEY,
  pack_id    text NOT NULL,
  version    integer NOT NULL,
  passed     boolean NOT NULL,
  cases      integer NOT NULL,
  failures   integer NOT NULL,
  -- Per case: id, whether it passed and why not. Translations of synthetic sentences only.
  report     jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (pack_id, version) REFERENCES pack_versions (pack_id, version)
);
CREATE INDEX pack_evals_latest ON pack_evals (pack_id, version, created_at DESC);

-- Our own numbers, and the pack that answers each. A number with no row gets the desk's pack (DESK_PACK).
CREATE TABLE pack_routes (
  number     text PRIMARY KEY,
  pack_id    text NOT NULL REFERENCES packs (pack_id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The pack an outbound job's calls use. NULL: the desk's pack.
ALTER TABLE outbound_jobs ADD COLUMN pack_id text REFERENCES packs (pack_id);
