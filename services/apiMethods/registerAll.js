// =====================================================
// Register all backend-mapped API methods (idempotent)
// =====================================================

const { listMethods } = require("./methodRegistry");
const { ensureEncounterSeenMethod } = require("./methods/encounterSeenMethod");
const {
  ensureSaveClinicalNoteDraftMethod,
} = require("./methods/saveClinicalNoteDraftMethod");
const {
  ensureSaveEncounterStickyNoteMethod,
} = require("./methods/saveEncounterStickyNoteMethod");
const {
  ensureCopyNoteSectionMethod,
} = require("./methods/copyNoteSectionMethod");
const {
  ensureSummarizeStickyNoteMethod,
} = require("./methods/summarizeStickyNoteMethod");
const {
  ensureEncounterSidelistMethods,
} = require("./methods/encounterSidelistMethod");
const {
  ensureEncounterProviderAssignmentMethods,
} = require("./methods/encounterProviderAssignmentMethod");
const {
  ensureGetEncounterMedicalCodesMethod,
} = require("./methods/encounterMedicalCodesMethod");
const {
  ensurePracticeWorklistMethods,
} = require("./methods/practiceWorklistMethod");
const {
  ensureBulkMarkSeenMethod,
} = require("./methods/bulkMarkSeenMethod");
const {
  ensureBulkSidelistMethods,
} = require("./methods/bulkSidelistMethod");
const {
  ensureBulkAssignProviderMethods,
} = require("./methods/bulkAssignProviderMethod");
const {
  ensureBulkMedicalCodesMethod,
} = require("./methods/bulkMedicalCodesMethod");
const {
  ensureClinicalSummaryExtractionMethods,
} = require("./methods/clinicalSummaryExtractionMethod");
const {
  ensureModifySummarizedNoteMethod,
} = require("./methods/modifySummarizedNoteMethod");
const {
  ensureModifyOriginalNoteMethod,
} = require("./methods/modifyOriginalNoteMethod");
const {
  ensureDuplicateEncounterMethod,
} = require("./methods/duplicateEncounterMethod");
const {
  ensureSignEncounterNotesMethod,
} = require("./methods/signEncounterNotesMethod");
const {
  ensureAddMedicalCodeToEncounterMethod,
} = require("./methods/addMedicalCodeToEncounterMethod");

function ensureApiMethodsRegistered() {
  ensureEncounterSeenMethod();
  // Sticky create before main clinical draft so "IMC as Sticky" does not draft
  ensureSaveEncounterStickyNoteMethod();
  // Register save-draft before summarize so generate+save wins over digest-only
  ensureSaveClinicalNoteDraftMethod();
  // Phase 2.6 — free-prompt Draft summarized-note modify (PUT /notes/:id)
  ensureModifySummarizedNoteMethod();
  // Phase 2.7 — free-prompt Draft original-note modify (PUT /notes/:id)
  ensureModifyOriginalNoteMethod();
  // Read-only copy/show note sections (original / summary / attestation)
  ensureCopyNoteSectionMethod();
  ensureSummarizeStickyNoteMethod();
  // Sidelist add/remove (write) + status check (read)
  ensureEncounterSidelistMethods();
  // Physician assign/reassign (write) + who/list (read)
  ensureEncounterProviderAssignmentMethods();
  // Scenario 11B — guarded single-encounter duplicate
  ensureDuplicateEncounterMethod();
  // Scenario 6B — individual Rounding List Sign Notes (encounter-level)
  ensureSignEncounterNotesMethod();
  // Scenario 4.1 — confirmed add one ICD/CPT (full-list merge save-draft)
  ensureAddMedicalCodeToEncounterMethod();
  // Read-only ICD/CPT codes from coding tables
  ensureGetEncounterMedicalCodesMethod();
  // Practice-level worklists (Phase 1 — read only, no patient required)
  ensurePracticeWorklistMethods();
  // Practice worklist bulk mark-seen (Phase 2.1 — confirm required)
  ensureBulkMarkSeenMethod();
  // Practice worklist bulk Sidelist (Phase 2.2 — confirm required)
  ensureBulkSidelistMethods();
  // Practice worklist bulk physician assign (Phase 2.3 — confirm required)
  ensureBulkAssignProviderMethods();
  // Practice worklist bulk medical codes (Phase 2.4 — read-only)
  ensureBulkMedicalCodesMethod();
  // Clinical summary extraction — patient + bulk (Phase 2.5 — read-only)
  ensureClinicalSummaryExtractionMethods();
  // Add new methods here. Writes declare backend.method + backend.path.
  // Read/derive methods (e.g. clinical note summarize) use local execute().
  return listMethods().map((m) => m.name);
}

ensureApiMethodsRegistered();

module.exports = {
  ensureApiMethodsRegistered,
};
