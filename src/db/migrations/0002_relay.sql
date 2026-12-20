-- Step 3: relay bookkeeping. Finished outbox rows are kept (done_at) so calls per order can be
-- measured; the due index covers only open rows.

-- A released HELD order's clock (DELAYED flag, order-age alert) starts at its release.
ALTER TABLE orders ADD COLUMN released_at timestamptz;

-- Oldest first: coalesce(released_at, accepted_at) of the order, copied when the row is created.
ALTER TABLE outbox ADD COLUMN priority_at timestamptz;
UPDATE outbox o SET priority_at = r.accepted_at FROM orders r WHERE r.order_no = o.order_no;
ALTER TABLE outbox ALTER COLUMN priority_at SET NOT NULL;

ALTER TABLE outbox ADD COLUMN done_at timestamptz;
ALTER TABLE outbox ADD COLUMN last_outcome text;

DROP INDEX outbox_due;
CREATE INDEX outbox_due ON outbox (next_attempt_at, priority_at) WHERE done_at IS NULL;
CREATE INDEX outbox_lease ON outbox (lease_until) WHERE done_at IS NULL AND lease_until IS NOT NULL;

-- The DELAYED sweep looks only at orders still on their way to the warehouse.
CREATE INDEX orders_in_flight ON orders (accepted_at)
  WHERE state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT') AND delayed_at IS NULL;
