-- Step 4: the DB gauges (src/metrics/db-gauges.ts) scan only open orders on every scrape.
-- Finished orders (13 months online) never enter this index.
CREATE INDEX orders_open ON orders (state) WHERE state IN ('RECEIVED', 'SUBMITTING', 'RETRY_WAIT', 'HELD');
