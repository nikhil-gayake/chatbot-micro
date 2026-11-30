-- Durable, coalesced change events for saved clinical note summaries.
-- This table stores source IDs and retry state, never note text.
CREATE TABLE IF NOT EXISTS clinical_vector_source_events (
  source_type TEXT NOT NULL DEFAULT 'transcription_summary',
  source_record_id UUID NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  dead_letter_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_type, source_record_id)
);

CREATE INDEX IF NOT EXISTS idx_clinical_vector_source_events_ready
  ON clinical_vector_source_events (available_at, claimed_until);

ALTER TABLE clinical_vector_backfill_progress
  ADD COLUMN IF NOT EXISTS last_reconciled_at TIMESTAMPTZ;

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

CREATE OR REPLACE FUNCTION clinical_vector_transcription_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM enqueue_clinical_vector_summary(OLD.id);
    RETURN OLD;
  END IF;
  PERFORM enqueue_clinical_vector_summary(NEW.id);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_vector_transcription_changed ON public.transcription_sessions;
CREATE TRIGGER trg_clinical_vector_transcription_changed
AFTER INSERT OR UPDATE OF summarized_text, is_summary_deleted, note_id, status, ended_at
  OR DELETE ON public.transcription_sessions
FOR EACH ROW EXECUTE FUNCTION clinical_vector_transcription_changed();

CREATE OR REPLACE FUNCTION clinical_vector_note_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  summary_id UUID;
  target_note_id UUID;
BEGIN
  target_note_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  FOR summary_id IN
    SELECT id FROM public.transcription_sessions
    WHERE note_id = target_note_id
  LOOP
    PERFORM enqueue_clinical_vector_summary(summary_id);
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_vector_note_changed ON public.clinical_notes;
CREATE TRIGGER trg_clinical_vector_note_changed
AFTER INSERT OR UPDATE OF status, note_type, source, encounter_id, dos
  OR DELETE ON public.clinical_notes
FOR EACH ROW EXECUTE FUNCTION clinical_vector_note_changed();

CREATE OR REPLACE FUNCTION clinical_vector_encounter_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  summary_id UUID;
  target_encounter_id UUID;
BEGIN
  target_encounter_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  FOR summary_id IN
    SELECT ts.id FROM public.transcription_sessions ts
    JOIN public.clinical_notes cn ON cn.id = ts.note_id
    WHERE cn.encounter_id = target_encounter_id
  LOOP
    PERFORM enqueue_clinical_vector_summary(summary_id);
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_vector_encounter_changed ON public.encounters;
CREATE TRIGGER trg_clinical_vector_encounter_changed
AFTER UPDATE OF is_delete, patient_id, location_id, date_of_service
  OR DELETE ON public.encounters
FOR EACH ROW EXECUTE FUNCTION clinical_vector_encounter_changed();

CREATE OR REPLACE FUNCTION clinical_vector_location_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  summary_id UUID;
  target_location_id UUID;
BEGIN
  target_location_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  FOR summary_id IN
    SELECT ts.id FROM public.transcription_sessions ts
    JOIN public.clinical_notes cn ON cn.id = ts.note_id
    JOIN public.encounters e ON e.id = cn.encounter_id
    WHERE e.location_id = target_location_id
  LOOP
    PERFORM enqueue_clinical_vector_summary(summary_id);
  END LOOP;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_vector_location_changed ON public.locations;
CREATE TRIGGER trg_clinical_vector_location_changed
AFTER UPDATE OF practice_id OR DELETE ON public.locations
FOR EACH ROW EXECUTE FUNCTION clinical_vector_location_changed();
