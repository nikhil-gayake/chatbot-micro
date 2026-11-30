-- Phase 0 — Universal AI Assistant foundation
-- Allow patient-free durable sessions and store session context kind.

-- General / practice sessions may have no selected patient.
ALTER TABLE public.chatbot_sessions
  ALTER COLUMN patient_id DROP NOT NULL;

-- Durable conversation context: NONE | PRACTICE | PATIENT | ENCOUNTER | COLLECTION
ALTER TABLE public.chatbot_sessions
  ADD COLUMN IF NOT EXISTS session_context text NOT NULL DEFAULT 'NONE';

COMMENT ON COLUMN public.chatbot_sessions.session_context IS
  'Universal assistant session kind: NONE, PRACTICE, PATIENT, ENCOUNTER, COLLECTION';

CREATE INDEX IF NOT EXISTS idx_chatbot_sessions_created_by_context
  ON public.chatbot_sessions (created_by, session_context);
