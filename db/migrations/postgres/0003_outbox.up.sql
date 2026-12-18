-- B05: transactional outbox, device event stream and idempotency keys (R2).

-- One row per event, written in the event's own transaction. Event ids are assigned when a
-- transaction inserts, not when it commits, so they cannot serve as a client cursor: a lower id
-- can become visible after a higher one. The publisher numbers rows (seq) only once they are
-- committed, one publisher at a time, so seq order is the order events became readable.
CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  event_id bigint NOT NULL UNIQUE REFERENCES events (id) ON DELETE CASCADE,
  task_id text NOT NULL,
  device_id text NOT NULL,
  seq bigint UNIQUE,
  published_at timestamptz,
  CHECK ((seq IS NULL) = (published_at IS NULL))
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE seq IS NULL;
CREATE INDEX outbox_device_seq ON outbox (device_id, seq) WHERE seq IS NOT NULL;

-- Last seq handed out. Its row lock is also the publisher mutex.
CREATE TABLE stream_head (
  id integer PRIMARY KEY CHECK (id = 1),
  last_seq bigint NOT NULL
);
INSERT INTO stream_head (id, last_seq) VALUES (1, 0);

-- Recorded in the same transaction as the change a keyed request made.
CREATE TABLE idempotency_keys (
  device_id text NOT NULL,
  key text NOT NULL,
  method text NOT NULL,
  request_hash text NOT NULL,
  task_id text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  PRIMARY KEY (device_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);
