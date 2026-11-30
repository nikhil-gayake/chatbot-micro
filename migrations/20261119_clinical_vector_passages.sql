-- Run on tiamdplus_staging after an RDS administrator enables pgvector.
-- This table is a derived index; original chart records remain authoritative.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    RAISE EXCEPTION 'pgvector must be enabled in this database before this migration';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS clinical_vector_passages (
  id BIGSERIAL PRIMARY KEY,
  practice_id UUID NOT NULL,
  patient_id UUID NOT NULL,
  encounter_id UUID,
  source_type TEXT NOT NULL,
  source_record_id UUID NOT NULL,
  source_version TEXT NOT NULL,
  source_updated_at TIMESTAMPTZ,
  passage_index INTEGER NOT NULL CHECK (passage_index >= 0),
  passage_text TEXT NOT NULL CHECK (length(passage_text) > 0),
  content_hash CHAR(64) NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding vector(768) NOT NULL,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT uq_clinical_vector_source_passage
    UNIQUE (practice_id, patient_id, source_type, source_record_id, source_version, passage_index)
);

CREATE INDEX IF NOT EXISTS idx_clinical_vector_scope
  ON clinical_vector_passages (practice_id, patient_id, embedding_model)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_clinical_vector_source
  ON clinical_vector_passages (source_type, source_record_id);
