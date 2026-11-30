-- Task 2.1: Epoch-scoped conversation history
-- Associate each durable chat message with the ClinicalContext epoch
-- under which it was created. Nullable so legacy rows are not inferred
-- as belonging to the current session epoch (fail closed for prompts).

ALTER TABLE public.chatbot_messages
  ADD COLUMN IF NOT EXISTS context_epoch integer;

CREATE INDEX IF NOT EXISTS idx_chatbot_messages_session_epoch
  ON public.chatbot_messages (session_id, context_epoch);
