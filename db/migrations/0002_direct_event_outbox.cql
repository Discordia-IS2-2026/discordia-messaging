-- Keep the confirmed-publish receipt with the permanent idempotency key.
-- The new outbox table is created by the idempotent schema baseline.
ALTER TABLE direct_send_keys ADD event_published boolean;
