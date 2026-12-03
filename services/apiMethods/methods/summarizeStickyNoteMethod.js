// =====================================================
// Method: summarize encounter clinical note → digest draft in chat
// =====================================================
// Same source as NoteEditor Summarize:
//   main clinical note raw_transcript (+ sticky if not already merged)
//   + optional chat addendum ("add: …" / prior turn)
// Does NOT write summarized_text back to the chart (chat draft only).

const { registerMethod } = require("../methodRegistry");
const {
  resolveEncounterTarget,
} = require("../../actions/encounterTargetResolver");
const { listPatientEncounters } = require("../../encounterService");
const {
  getPatientIdentityForDigest,
} = require("../../stickyNoteService");
const {
  buildNoteDigestSourceText,
} = require("../../clinicalNoteSourceService");
const {
  generateNoteSummaryFromText,
} = require("../../noteDigestClient");

const METHOD_NAME = "summarize_encounter_sticky_note";

function detectSummarizeStickyIntent(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower) return null;

  // Sticky create / clinical draft are different methods — do not steal those
  try {
    const {
      detectSaveStickyNoteIntent,
    } = require("../../actions/stickyNoteSaveAction");
    if (detectSaveStickyNoteIntent(prompt)?.matched) return null;
  } catch {
    /* optional */
  }
  const {
    detectSaveClinicalNoteDraftIntent,
  } = require("../../actions/clinicalNoteDraftAction");
  if (detectSaveClinicalNoteDraftIntent(prompt)) return null;

  const wantsSummary =
    /\bsummari[sz]e\b/.test(lower) ||
    /\bsummuriz/.test(lower) ||
    /\bdigest\b/.test(lower) ||
    /\bgenerate\b.{0,40}\bnote\b/.test(lower) ||
    /\bnote\s+summary\b/.test(lower) ||
    /\bsummary\s+note\b/.test(lower) ||
    /\bprepare\b.{0,40}\b(progress|soap|consult|discharge|clinical)\b.{0,20}\bnote\b/.test(
      lower,
    );

  if (!wantsSummary) return null;

  const noteish =
    /\b(note|sticky|transcript|soap|progress|clinical|encounter)\b/.test(
      lower,
    ) ||
    /\badd\b/.test(lower) ||
    lower.length <= 64;

  if (!noteish) return null;

  return { matched: true };
}

/**
 * Optional free-text addendum for summarize.
 * Supports:
 *   - "add: fever 3 days and summarize the note"
 *   - "3 days fever summurized this on latest encounter"
 *   - "add … summarize …\n\nclinical lines below"
 */
function extractNoteAddendum(prompt) {
  const raw = String(prompt || "");

  // Text after the summarize line (often the real clinical add-on)
  const afterSumm = raw.match(
    /summ[au]?ri[sz]e[ds]?\b[^\n]*\n+([\s\S]+)$/i,
  );
  const afterText = afterSumm ? String(afterSumm[1] || "").trim() : "";

  let lead = "";

  const colon = raw.match(
    /^\s*add\s*:\s*([\s\S]+?)(?=\s+and\s+summ|\s+summ|$)/i,
  );
  if (colon) lead = String(colon[1] || "").trim();

  if (!lead) {
    const addBelow = raw.match(
      /^\s*add\s+below\s+words?\s+([\s\S]+?)(?=\s+and\s+summ|\s+summ|$)/i,
    );
    if (addBelow) lead = String(addBelow[1] || "").trim();
  }

  if (!lead) {
    const beforeSumm = raw.match(
      /^([\s\S]+?)\s+(?:and\s+)?summ[au]?ri[sz]e[ds]?\b[\s\S]*$/i,
    );
    if (beforeSumm) {
      const candidate = String(beforeSumm[1] || "")
        .replace(/^\s*add\s*:?\s*/i, "")
        .trim();
      if (
        candidate &&
        candidate.length <= 500 &&
        !/^(encounter|seen|unseen|confirm|cancel|below\s+words?)\b/i.test(
          candidate,
        )
      ) {
        lead = candidate;
      }
    }
  }

  // Prefer the longer useful chunk (after-text often holds sticky paste)
  if (afterText && afterText.length >= (lead ? lead.length : 0)) {
    return afterText;
  }
  return lead;
}

function detectNoteType(prompt) {
  const lower = String(prompt || "").toLowerCase();
  if (lower.includes("progress note")) return "progress_note";
  if (lower.includes("soap")) return "soap";
  if (
    lower.includes("h&p") ||
    lower.includes("history and physical") ||
    lower.includes("history & physical")
  ) {
    return "history_physical";
  }
  if (lower.includes("consult")) return "consultation_note";
  if (lower.includes("discharge")) return "discharge_summary";
  if (lower.includes("op follow") || lower.includes("outpatient follow")) {
    return "op_followup_note";
  }
  return "summary_note";
}

function ensureSummarizeStickyNoteMethod() {
  if (require("../methodRegistry").getMethod(METHOD_NAME)) return METHOD_NAME;

  registerMethod({
    name: METHOD_NAME,
    title: "Summarize encounter clinical note",
    description:
      "Summarize THIS encounter's clinical note (same as NoteEditor: main raw_transcript) " +
      "into a draft in chat. Optional: add clinician text first " +
      "(add: fever 3 days and summarize / prior message + summarize). " +
      "Does NOT mark seen, sign, or save the summary back to the chart.",
    riskLevel: "R0",
    writeCapable: false,
    requiresConfirm: false,
    requiresPatient: true,
    requiresPractice: true,
    chatRoutable: true,

    fastMatch(prompt) {
      const hit = detectSummarizeStickyIntent(prompt);
      if (!hit) return null;
      return {
        matched: true,
        payload: {
          noteType: detectNoteType(prompt),
          addendum: extractNoteAddendum(prompt) || undefined,
        },
        confidence: 0.92,
      };
    },

    payloadSchema: {
      required: ["encounterId"],
      properties: {
        encounterId: {
          type: "uuid",
          ask: "Which encounter note should I summarize? Send the Encounter ID (UUID) or visit date (YYYY-MM-DD).",
        },
        noteType: {
          type: "string",
          ask: "Which note type? (summary_note, progress_note, soap, …)",
        },
        addendum: {
          type: "string",
          ask: "Optional text to add before summarizing (e.g. new symptoms).",
        },
      },
    },

    async resolvePayload({ payload, clinicalContext, history, pool }) {
      const next = { ...payload };
      const hint = String(next.hintPrompt || "").trim();

      if (!next.noteType && hint) {
        next.noteType = detectNoteType(hint);
      }
      if (!next.addendum && hint) {
        const add = extractNoteAddendum(hint);
        if (add) next.addendum = add;
      }

      // Prior user turn as clinical addendum ("3 days fever" then "summarize")
      if (!next.addendum && Array.isArray(history) && history.length) {
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const turn = history[i];
          if (!turn || turn.role !== "user") continue;
          const prev = String(turn.content || "").trim();
          if (!prev || prev === hint) continue;
          if (detectSummarizeStickyIntent(prev)) continue;
          if (prev.length > 600) continue;
          if (
            /^(encounter|seen|unseen|confirm|cancel)\b/i.test(prev) ||
            /^[0-9a-f-]{36}$/i.test(prev) ||
            /^\d+\s*\n\d{4}-\d{2}-\d{2}/.test(prev)
          ) {
            continue;
          }
          next.addendum = prev;
          break;
        }
      }

      if (!next.encounterId && pool) {
        let encounters = [];
        try {
          encounters = await listPatientEncounters(pool, clinicalContext, {
            limit: 25,
          });
        } catch {
          encounters = [];
        }
        const resolved = resolveEncounterTarget({
          prompt: hint,
          history,
          clinicalContext,
          encounters,
        });
        if (resolved.encounterId) {
          next.encounterId = resolved.encounterId;
        }
      }

      delete next.hintPrompt;
      return next;
    },

    async execute({ args, clinicalContext, pool }) {
      const addendum = String(args.addendum || "").trim();
      const source = await buildNoteDigestSourceText({
        pool,
        clinicalContext,
        encounterId: args.encounterId,
        addendum,
      });

      if (!source.ok) {
        const tried = args.encounterId
          ? ` (encounter ${args.encounterId})`
          : "";
        return {
          ok: false,
          message:
            (source.error || "No note content found.") +
            tried +
            " You can still say `add: your text` and summarize.",
        };
      }

      const identity = await getPatientIdentityForDigest(pool, clinicalContext);
      const noteType = args.noteType || "summary_note";

      const digest = await generateNoteSummaryFromText({
        text: source.text,
        noteType,
        specialty: source.specialty || "General Medicine",
        dos: source.dos,
        userId: clinicalContext.actorId,
        patientName: identity.name,
        patientMrn: identity.mrn || source.mrn || "",
        patientDob: identity.dob,
        encounterId: source.encounterId,
        clinicalNoteId: source.noteId,
      });

      if (!digest.ok) {
        return {
          ok: false,
          message: `Failed to generate note: ${digest.error}`,
          mismatch: digest.mismatch || null,
        };
      }

      const onlyAddendum =
        Array.isArray(source.sources) &&
        source.sources.length === 1 &&
        source.sources[0] === "chat_addendum";
      const prefix = onlyAddendum
        ? "No chart note on file for that encounter — summarizing from your added text only.\n\n"
        : "";

      return {
        ok: true,
        via: "clinical_note_digest",
        encounterId: source.encounterId,
        noteId: source.noteId,
        sources: source.sources,
        message: `${prefix}${digest.summary}`,
      };
    },
  });

  return METHOD_NAME;
}

module.exports = {
  METHOD_NAME,
  ensureSummarizeStickyNoteMethod,
  detectSummarizeStickyIntent,
  extractNoteAddendum,
};
