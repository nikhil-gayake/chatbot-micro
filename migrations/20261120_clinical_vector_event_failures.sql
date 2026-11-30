-- Record non-retryable indexing failures without storing chart text.
ALTER TABLE clinical_vector_source_events
  ADD COLUMN IF NOT EXISTS last_error_code TEXT,
  ADD COLUMN IF NOT EXISTS dead_letter_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION enqueue_clinical_vector_summary(summary_id UUID)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO clinical_vector_source_events (source_type, source_record_id)
  VALUES ('transcription_summary', summary_id)
  ON CONFLICT (source_type, source_record_id) DO UPDATE
    SET revision = clinical_vector_source_events.revision + 1,
        available_at = NOW(), attempts = 0,
        dead_letter_at = NULL, last_error_code = NULL,
        updated_at = NOW();
END;
$$;
