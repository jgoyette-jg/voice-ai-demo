-- Secrets for pack tools, encrypted at rest (AES-256-GCM; apps/api/src/secrets.ts). No plaintext column.
CREATE TABLE secrets (
  name       text PRIMARY KEY,
  ciphertext bytea NOT NULL,
  nonce      bytea NOT NULL,
  tag        bytea NOT NULL,
  -- Which master key sealed it, so the master key can be rotated.
  key_id     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  rotated_at timestamptz NOT NULL DEFAULT now()
);

-- Every retrieval by a worker: which secret, for which call, when. Never the value.
CREATE TABLE secret_access (
  id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name    text NOT NULL,
  call_id uuid,
  worker  text,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX secret_access_recent ON secret_access (name, at);
