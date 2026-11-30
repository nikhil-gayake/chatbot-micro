-- Controlled clinical action gateway (Slice 03).
-- Model proposes; server validates, stores preview, commits once.

CREATE TABLE IF NOT EXISTS chatbot_action_requests (
  id UUID PRIMARY KEY,
  actor_id UUID NOT NULL,
  practice_id UUID NOT NULL,
  patient_id UUID NOT NULL,
  encounter_id UUID NULL,
  action_type VARCHAR(64) NOT NULL,
  state VARCHAR(32) NOT NULL
    CHECK (state IN (
      'preview',
      'approved',
      'committed',
      'rejected',
      'expired',
      'failed'
    )),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  preview_text TEXT NOT NULL,
  result JSONB NULL,
  error_message TEXT NULL,
  idempotency_key VARCHAR(128) NULL,
  expected_version INTEGER NOT NULL DEFAULT 1,
  context_epoch INTEGER NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ NULL,
  committed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_chatbot_action_idempotency
  ON chatbot_action_requests (actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_chatbot_action_actor_state
  ON chatbot_action_requests (actor_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_chatbot_action_patient
  ON chatbot_action_requests (practice_id, patient_id, created_at DESC);
