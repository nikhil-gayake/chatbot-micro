-- Phase 2.1: practice-scoped bulk actions may have no patient_id.
-- Individual patient-bound actions continue to set patient_id.

ALTER TABLE public.chatbot_action_requests
  ALTER COLUMN patient_id DROP NOT NULL;
