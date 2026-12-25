ALTER TABLE outbox ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_outbox_idempotency_key ON outbox(idempotency_key) WHERE idempotency_key IS NOT NULL;
