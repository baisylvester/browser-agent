-- Browser Agent PostgreSQL schema, version 1 (ticket B03).
--
-- Typed columns hold identifiers, enums, counters and timestamps. Documents (observations,
-- files, approvals, command bodies, results, event payloads) and free text use the `json`
-- type, not `jsonb`: `json` keeps the exact text, so key order and NUL characters survive a
-- round trip, matching the SQLite store byte for byte. Timestamps are epoch milliseconds
-- (bigint), the same values the API exposes.
--
-- Owner/tenant columns (R3, ticket B06) and lease tables (R2, ticket B04) are added by later
-- migrations.

CREATE TABLE tasks (
  id                 text PRIMARY KEY,
  ordinal            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  device_id          text NOT NULL,
  schema_version     integer NOT NULL,
  goal               json NOT NULL,
  mode               text NOT NULL CHECK (mode IN ('guide', 'assist', 'delegate')),
  status             text NOT NULL CHECK (status IN ('RUNNING', 'WAITING_FOR_USER', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED')),
  reason             text NOT NULL DEFAULT '',
  version            integer NOT NULL CHECK (version >= 0),
  steps              integer NOT NULL CHECK (steps >= 0),
  origin             text NOT NULL,
  snapshot           json NOT NULL,
  files              json NOT NULL,
  pending            json,
  current_command_id text,
  last_result        json,
  created_at         bigint NOT NULL,
  updated_at         bigint NOT NULL
);
CREATE INDEX tasks_device_status ON tasks (device_id, status);

-- Conversation, append-only. `text` is a JSON string so any character can be stored.
CREATE TABLE messages (
  task_id  text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  seq      integer NOT NULL CHECK (seq >= 0),
  id       text NOT NULL,
  role     text NOT NULL CHECK (role IN ('user', 'assistant')),
  modality text NOT NULL CHECK (modality IN ('chat', 'voice')),
  text     json NOT NULL,
  at       bigint NOT NULL,
  PRIMARY KEY (task_id, seq)
);

-- Command journal. A row is written when a command is dispatched and is never deleted; its
-- status moves from PENDING (or a provisional UNKNOWN) to the reported outcome.
CREATE TABLE commands (
  id         text PRIMARY KEY,
  task_id    text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  body       json NOT NULL,
  status     text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REJECTED', 'UNKNOWN')),
  result     json,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX commands_task ON commands (task_id, created_at);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_current_command_fk FOREIGN KEY (current_command_id)
  REFERENCES commands (id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE events (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id        text NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  type           text NOT NULL,
  at             bigint NOT NULL,
  payload        json NOT NULL,
  schema_version integer NOT NULL
);
CREATE INDEX events_task ON events (task_id, id);
