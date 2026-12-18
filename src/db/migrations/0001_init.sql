-- Step 2 schema: orders, lines, outbox (the relay's work queue) and idempotency keys.
-- Every time value is passed in from src/clock; nothing here reads the database clock.

CREATE SEQUENCE order_no_seq;

CREATE TABLE orders (
  order_no          text PRIMARY KEY,               -- generated once at intake, reused on every warehouse attempt
  source            text NOT NULL CHECK (source IN ('rep', 'portal', 'chain')),
  retailer_id       text NOT NULL,
  rep_id            text,
  chain_id          text,
  client_key        text,                           -- rep: tablet order ID; chain: PO number; portal: none
  client_ref        text,                           -- X-Client-Ref / clientRef: stored and logged, never used in a decision
  content_hash      text NOT NULL,                  -- retailer + canonical multiset of lines
  line_count        integer NOT NULL,
  client_created_at timestamptz,                    -- tablet time; never used for order age
  accepted_at       timestamptz NOT NULL,           -- order age is measured from here
  state             text NOT NULL CHECK (state IN
                      ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT', 'HELD', 'FULFILLED', 'FAILED', 'CLOSED_DUPLICATE')),
  delayed_at        timestamptz,                    -- DELAYED flag (set by the relay at 10 min)
  held_of           text REFERENCES orders (order_no),
  failure_code      text,
  failure_text      text,
  fulfilled_at      timestamptz,
  closed_at         timestamptz
);

-- PO numbers are unique per retailer, not across retailers.
CREATE UNIQUE INDEX orders_chain_po ON orders (retailer_id, client_key) WHERE source = 'chain';
-- Identical-contents checks (10-minute rule, hold rule).
CREATE INDEX orders_identical ON orders (retailer_id, content_hash, accepted_at);
-- What the apps and the portal list.
CREATE INDEX orders_by_retailer ON orders (retailer_id, accepted_at DESC);
CREATE INDEX orders_by_rep ON orders (rep_id, accepted_at DESC) WHERE rep_id IS NOT NULL;
-- Customer-service lists.
CREATE INDEX orders_cs_lists ON orders (state, accepted_at) WHERE state IN ('HELD', 'FAILED');
CREATE INDEX orders_delayed ON orders (accepted_at) WHERE delayed_at IS NOT NULL;

CREATE TABLE order_lines (
  order_no       text NOT NULL REFERENCES orders (order_no) ON DELETE CASCADE,
  line_no        integer NOT NULL,
  product_code   text NOT NULL,
  quantity       bigint NOT NULL CHECK (quantity > 0),
  unit_price     numeric NOT NULL CHECK (unit_price >= 0), -- unconstrained numeric keeps the scale sent ("4.30")
  promotion_code text,
  PRIMARY KEY (order_no, line_no)
);

-- The relay's work queue: one row per order to send. A HELD order has no row until it is released.
CREATE TABLE outbox (
  order_no        text PRIMARY KEY REFERENCES orders (order_no),
  created_at      timestamptz NOT NULL,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  lease_until     timestamptz,
  lease_owner     text,
  last_error      text
);
CREATE INDEX outbox_due ON outbox (next_attempt_at);

-- Per-source idempotency keys: rep (rep, tablet order ID) 96 h; chain (retailer, PO) 13 months.
CREATE TABLE idempotency_keys (
  scope        text NOT NULL CHECK (scope IN ('rep', 'chain')),
  key          text NOT NULL,
  payload_hash text NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('accepted', 'rejected')),
  order_no     text REFERENCES orders (order_no),
  reasons      jsonb,
  created_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (scope, key),
  CHECK ((outcome = 'accepted') = (order_no IS NOT NULL))
);
CREATE INDEX idempotency_expiry ON idempotency_keys (scope, expires_at);
