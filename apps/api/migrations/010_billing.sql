-- Orgs, operator accounts and billing (docs/decisions.md, 20). An org is a customer: it owns its packs
-- (lines of business), the numbers routed to them, and its operators, and it gets one bill.

CREATE TABLE orgs (
  id         text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9-]{1,40}$'),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Which org a pack belongs to. Set for the built-in packs when they are seeded (apps/api/src/billing.ts).
ALTER TABLE packs ADD COLUMN org_id text REFERENCES orgs (id);

-- Operator accounts: who may take calls, and the seats an org pays for. calls.operator_id holds the
-- account id. Disabled accounts stay, so history still names them; a disabled account is not a seat.
CREATE TABLE operators (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  org_id      text NOT NULL REFERENCES orgs (id),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

-- An org's price book: one row per change. The price for a code at an instant is the latest row whose
-- effective_from is not after it. Money in micro-dollars. $0 is a price: tracked, not charged.
CREATE TABLE prices (
  id             bigserial PRIMARY KEY,
  org_id         text NOT NULL REFERENCES orgs (id),
  item_code      text NOT NULL,
  unit_micros    bigint NOT NULL CHECK (unit_micros >= 0),
  per            numeric NOT NULL CHECK (per > 0),
  rounding       text NOT NULL CHECK (rounding IN ('exact', 'call')),
  effective_from timestamptz NOT NULL DEFAULT now(),
  note           text
);
CREATE INDEX prices_current ON prices (org_id, item_code, effective_from DESC);

-- The usage ledger: append-only, one row per chargeable fact, written as it happens. event_id makes a
-- retry or a second API instance harmless. price_id is the price in force when it happened.
CREATE TABLE usage_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id    text NOT NULL UNIQUE,
  org_id      text NOT NULL REFERENCES orgs (id),
  item_code   text NOT NULL,
  quantity    numeric NOT NULL CHECK (quantity >= 0),
  call_id     uuid REFERENCES calls (id),
  operator_id text,
  pack_id     text,
  price_id    bigint REFERENCES prices (id),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  -- Which tool, which state: never call content.
  detail      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX usage_by_org ON usage_events (org_id, occurred_at);
CREATE INDEX usage_by_call ON usage_events (call_id);

-- When the call entered its current state, so the stretch it spent there can be metered on leaving it.
ALTER TABLE calls ADD COLUMN state_since timestamptz;
UPDATE calls SET state_since = updated_at;
