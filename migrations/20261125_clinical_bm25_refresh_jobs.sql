-- Durable, coalesced BM25 patient refresh outbox.
-- Stores practice/patient IDs and retry state only — never note text or PHI content.

CREATE TABLE IF NOT EXISTS clinical_bm25_refresh_jobs (
  practice_id UUID NOT NULL,
  patient_id UUID NOT NULL,
  revision BIGINT NOT NULL DEFAULT 1,
  reason TEXT,
  force BOOLEAN NOT NULL DEFAULT FALSE,
  actor_id UUID,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  dead_letter_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (practice_id, patient_id)
);

CREATE INDEX IF NOT EXISTS idx_clinical_bm25_refresh_ready
  ON clinical_bm25_refresh_jobs (available_at, claimed_until)
  WHERE dead_letter_at IS NULL;

CREATE OR REPLACE FUNCTION enqueue_clinical_bm25_patient_refresh(
  p_practice_id UUID,
  p_patient_id UUID,
  p_reason TEXT DEFAULT 'db_trigger',
  p_force BOOLEAN DEFAULT TRUE
)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  IF p_practice_id IS NULL OR p_patient_id IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO clinical_bm25_refresh_jobs (
    practice_id, patient_id, reason, force, available_at, attempts, updated_at
  ) VALUES (
    p_practice_id, p_patient_id, p_reason, COALESCE(p_force, TRUE), NOW(), 0, NOW()
  )
  ON CONFLICT (practice_id, patient_id) DO UPDATE
    SET revision = clinical_bm25_refresh_jobs.revision + 1,
        available_at = NOW(),
        attempts = 0,
        dead_letter_at = NULL,
        last_error_code = NULL,
        reason = EXCLUDED.reason,
        force = clinical_bm25_refresh_jobs.force OR EXCLUDED.force,
        claimed_until = NULL,
        updated_at = NOW();
END;
$$;

CREATE OR REPLACE FUNCTION clinical_bm25_note_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  target_note_id UUID;
  target_patient_id UUID;
  target_practice_id UUID;
BEGIN
  target_note_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
  SELECT e.patient_id, l.practice_id
    INTO target_patient_id, target_practice_id
    FROM public.encounters e
    JOIN public.locations l ON l.id = e.location_id
   WHERE e.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.encounter_id ELSE NEW.encounter_id END
   LIMIT 1;
  PERFORM enqueue_clinical_bm25_patient_refresh(
    target_practice_id,
    target_patient_id,
    'clinical_notes_' || LOWER(TG_OP),
    TRUE
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_bm25_note_changed ON public.clinical_notes;
CREATE TRIGGER trg_clinical_bm25_note_changed
AFTER INSERT
   OR UPDATE OF status, note_type, source, encounter_id, dos
   OR DELETE ON public.clinical_notes
FOR EACH ROW EXECUTE FUNCTION clinical_bm25_note_changed();

CREATE OR REPLACE FUNCTION clinical_bm25_transcription_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  target_note_id UUID;
  target_patient_id UUID;
  target_practice_id UUID;
BEGIN
  target_note_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.note_id ELSE NEW.note_id END;
  IF target_note_id IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  SELECT e.patient_id, l.practice_id
    INTO target_patient_id, target_practice_id
    FROM public.clinical_notes cn
    JOIN public.encounters e ON e.id = cn.encounter_id
    JOIN public.locations l ON l.id = e.location_id
   WHERE cn.id = target_note_id
   LIMIT 1;
  PERFORM enqueue_clinical_bm25_patient_refresh(
    target_practice_id,
    target_patient_id,
    'transcription_' || LOWER(TG_OP),
    TRUE
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_bm25_transcription_changed ON public.transcription_sessions;
CREATE TRIGGER trg_clinical_bm25_transcription_changed
AFTER INSERT
   OR UPDATE OF raw_transcript, summarized_text, is_original_deleted, is_summary_deleted, note_id, status, ended_at
   OR DELETE ON public.transcription_sessions
FOR EACH ROW EXECUTE FUNCTION clinical_bm25_transcription_changed();

CREATE OR REPLACE FUNCTION clinical_bm25_encounter_changed()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  target_patient_id UUID;
  target_practice_id UUID;
BEGIN
  target_patient_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.patient_id ELSE NEW.patient_id END;
  SELECT l.practice_id INTO target_practice_id
    FROM public.locations l
   WHERE l.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.location_id ELSE NEW.location_id END
   LIMIT 1;
  PERFORM enqueue_clinical_bm25_patient_refresh(
    target_practice_id,
    target_patient_id,
    'encounter_' || LOWER(TG_OP),
    TRUE
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_clinical_bm25_encounter_changed ON public.encounters;
CREATE TRIGGER trg_clinical_bm25_encounter_changed
AFTER UPDATE OF is_delete, patient_id, location_id, date_of_service
   OR DELETE ON public.encounters
FOR EACH ROW EXECUTE FUNCTION clinical_bm25_encounter_changed();
