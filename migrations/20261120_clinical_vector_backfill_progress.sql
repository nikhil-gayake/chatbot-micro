-- Resumable patient-scoped saved-summary indexing. No clinical text is stored here.
CREATE TABLE IF NOT EXISTS clinical_vector_backfill_progress (
  practice_id UUID NOT NULL,
  patient_id UUID NOT NULL,
  source_type TEXT NOT NULL,
  last_source_id UUID NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'complete')),
  scanned_count BIGINT NOT NULL DEFAULT 0,
  indexed_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (practice_id, patient_id, source_type)
);
