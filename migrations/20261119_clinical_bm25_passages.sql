-- Clinical BM25 passage index (Slice 02 baseline schema).
-- Source of truth remains clinical_notes / transcription_sessions.
-- Live search can operate without rows; durable index is optional.

CREATE TABLE IF NOT EXISTS clinical_bm25_passages (
  id BIGSERIAL PRIMARY KEY,
  patient_id UUID NOT NULL,
  encounter_id UUID NULL,
  practice_id UUID NULL,
  source_type VARCHAR(40) NOT NULL
    CHECK (source_type IN (
      'transcription_summary',
      'transcription_raw',
      'transcription_final',
      'encounter_final_note'
    )),
  source_record_id UUID NOT NULL,
  note_id UUID NULL,
  note_status VARCHAR(40) NULL,
  note_type VARCHAR(100) NULL,
  heading VARCHAR(200) NULL,
  passage_index INTEGER NOT NULL,
  passage_text TEXT NOT NULL,
  searchable_text TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  content_hash CHAR(64) NOT NULL,
  field_weight NUMERIC(6, 3) NOT NULL DEFAULT 1.0,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_clinical_bm25_source_passage
    UNIQUE (source_type, source_record_id, passage_index)
);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_patient
  ON clinical_bm25_passages (patient_id);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_practice_patient
  ON clinical_bm25_passages (practice_id, patient_id);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_source
  ON clinical_bm25_passages (source_type, source_record_id);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_note
  ON clinical_bm25_passages (note_id);

CREATE TABLE IF NOT EXISTS clinical_bm25_corpus_stats (
  scope_key VARCHAR(80) PRIMARY KEY,
  scope_type VARCHAR(20) NOT NULL
    CHECK (scope_type IN ('practice', 'global')),
  practice_id UUID NULL,
  doc_count INTEGER NOT NULL DEFAULT 0,
  total_token_count BIGINT NOT NULL DEFAULT 0,
  avg_doc_length NUMERIC(14, 4) NOT NULL DEFAULT 0,
  term_doc_freq JSONB NOT NULL DEFAULT '{}'::jsonb,
  index_version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_corpus_practice
  ON clinical_bm25_corpus_stats (practice_id);
