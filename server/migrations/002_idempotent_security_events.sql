ALTER TABLE security_events
  ADD COLUMN client_operation_id text UNIQUE;
