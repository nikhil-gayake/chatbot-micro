// =====================================================
// CLINICAL ACTION TYPES (R1+)
// =====================================================

const ACTION_TYPES = Object.freeze({
  MARK_ENCOUNTER_SEEN: "MARK_ENCOUNTER_SEEN",
  MARK_ENCOUNTER_UNSEEN: "MARK_ENCOUNTER_UNSEEN",
  /** Practice worklist bulk mark-seen — payload: { encounterIds[], collectionId, ... } */
  BULK_MARK_ENCOUNTER_SEEN: "BULK_MARK_ENCOUNTER_SEEN",
  /** Practice worklist bulk Sidelist add/remove — payload: { encounterIds[], is_sidelist, ... } */
  BULK_UPDATE_ENCOUNTER_SIDELIST: "BULK_UPDATE_ENCOUNTER_SIDELIST",
  /** Practice worklist bulk physician assign — payload: { encounterIds[], userId, ... } */
  BULK_ASSIGN_ENCOUNTER_PROVIDER: "BULK_ASSIGN_ENCOUNTER_PROVIDER",
  /** Generic registry method — payload: { methodName, ...args } */
  API_METHOD: "API_METHOD",
});

const ACTION_STATES = Object.freeze({
  PREVIEW: "preview",
  APPROVED: "approved",
  COMMITTED: "committed",
  REJECTED: "rejected",
  EXPIRED: "expired",
  FAILED: "failed",
});

const ACTION_PREVIEW_TTL_MS = Number(process.env.ACTION_PREVIEW_TTL_MS) || 5 * 60 * 1000;

module.exports = {
  ACTION_TYPES,
  ACTION_STATES,
  ACTION_PREVIEW_TTL_MS,
};
