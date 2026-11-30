// =====================================================
// CHATBOT STAFF ROLE HELPERS
// =====================================================
// Role names come from Tiamd-plus-backend authController.mapRoles
// and staff JWT payload (role = user.type, roles = computedRoles).
// Portal tokens use role/roles PATIENT and app: "TIA_CARE".

function normalizeRole(role) {
  return String(role || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
}

/** Roles observed in staff JWT / mapRoles / practiceController. */
const STAFF_ROLES = new Set([
  "SUPER_ADMIN",
  "TENANT",
  "USER",
  "PROVIDER",
  "PCP_PHYSICIAN",
  "ADMITTING_PHYSICIAN",
  "RESIDENT",
  "NURSE_PRACTITIONER",
  "APP_PROVIDER",
  "CART",
  "ADMIN",
]);

function collectRoles(user) {
  const roles = new Set();
  if (user?.role) roles.add(normalizeRole(user.role));
  if (Array.isArray(user?.roles)) {
    user.roles.forEach((r) => {
      const n = normalizeRole(r);
      if (n) roles.add(n);
    });
  }
  return roles;
}

function isFrontOfficeRole(role) {
  return normalizeRole(role).includes("FRONT_OFFICE");
}

/**
 * True when the JWT subject may use the doctor/staff chatbot.
 * Fail closed for missing roles, PATIENT-only, and TIA Care portal tokens.
 */
function isAllowedChatbotUser(user) {
  if (!user || !user.id) return false;

  if (String(user.app || "").toUpperCase() === "TIA_CARE") {
    return false;
  }

  const roles = collectRoles(user);
  if (roles.size === 0) return false;

  const hasStaffRole = [...roles].some(
    (r) => STAFF_ROLES.has(r) || isFrontOfficeRole(r),
  );

  if (roles.has("PATIENT") && !hasStaffRole) {
    return false;
  }

  return hasStaffRole;
}

module.exports = {
  normalizeRole,
  collectRoles,
  STAFF_ROLES,
  isFrontOfficeRole,
  isAllowedChatbotUser,
};
