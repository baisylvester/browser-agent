-- Rolls back 0001_init. Deletes all task data.
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_current_command_fk;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS commands;
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS tasks;
