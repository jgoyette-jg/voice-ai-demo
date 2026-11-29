-- Domain packs as versioned data (docs/decisions.md, 14). A version is never changed once written;
-- publishing writes a new one, and rolling back points the pack at an older one.
CREATE TABLE pack_versions (
  pack_id    text NOT NULL,
  version    integer NOT NULL CHECK (version >= 1),
  body       jsonb NOT NULL,
  note       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pack_id, version)
);

CREATE TABLE packs (
  pack_id        text PRIMARY KEY,
  active_version integer NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (pack_id, active_version) REFERENCES pack_versions (pack_id, version)
);

-- Each call keeps the version it started with: an edit applies to the next call, never mid-call.
ALTER TABLE calls ADD COLUMN pack_id text;
ALTER TABLE calls ADD COLUMN pack_version integer;
