const express = require("express");

const router = express.Router();

const {
  askAI,
  generateWithHistory,
  updateDoctorPreferences,
  searchPatientsForChat,
  getAllChatSessions,
  getSingleChatSession,
  deleteChat,
  renameChat,
  searchPatients,
} = require("../controllers/aiController");
const {
  extractFoPatientDocumentHandler,
} = require("../controllers/ocrFoExtractController");
const { ocrUploadSingle } = require("../middleware/ocrUpload");

const { createRateLimiter } = require("../middleware/rateLimit");

const aiWindowMs = parseInt(process.env.RATE_LIMIT_AI_WINDOW_MS || `${60 * 1000}`, 10);
const aiMax = parseInt(process.env.RATE_LIMIT_AI_MAX || "30", 10);
const sessionWindowMs = parseInt(
  process.env.RATE_LIMIT_SESSION_WINDOW_MS || `${60 * 1000}`,
  10,
);
const sessionMax = parseInt(process.env.RATE_LIMIT_SESSION_MAX || "120", 10);

const aiRateLimit = createRateLimiter({
  windowMs: aiWindowMs,
  max: aiMax,
  message: "Too many AI requests. Please try again later.",
});

const sessionRateLimit = createRateLimiter({
  windowMs: sessionWindowMs,
  max: sessionMax,
  message: "Too many requests. Please try again later.",
});
const preferenceRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 5,
  message: "Too many preference updates. Please try again later.",
});

// =====================================================
// AI CHAT (stricter rate limit)
// =====================================================

router.post("/generate-with-history", aiRateLimit, generateWithHistory);
router.put("/doctor-preferences", preferenceRateLimit, updateDoctorPreferences);

// =====================================================
// PATIENT SEARCH (practice-scoped picker)
// =====================================================

router.get("/patients/search", sessionRateLimit, searchPatientsForChat);
router.post("/patients/search", sessionRateLimit, searchPatientsForChat);

// =====================================================
// PATIENT SEARCH (for chatbot patient selector)
// =====================================================

router.get("/patient-search", sessionRateLimit, searchPatients);

// =====================================================
// SIMPLE AI
// =====================================================

router.post("/ask", aiRateLimit, askAI);

// =====================================================
// FO OCR EXTRACT (authenticated proxy — no patient create)
// =====================================================

router.post(
  "/ocr/fo/patient-document/extract",
  aiRateLimit,
  ocrUploadSingle,
  extractFoPatientDocumentHandler,
);

// =====================================================
// GET ALL USER CHATS
// =====================================================

router.get("/chat-sessions", sessionRateLimit, getAllChatSessions);

// =====================================================
// GET SINGLE CHAT
// =====================================================

router.get("/chat-session/:sessionId", sessionRateLimit, getSingleChatSession);

// =====================================================
// DELETE CHAT
// =====================================================

router.delete("/chat-session/:sessionId", sessionRateLimit, deleteChat);

// =====================================================
// RENAME CHAT TITLE
// =====================================================

router.patch("/chat-session/:sessionId", sessionRateLimit, renameChat);

module.exports = router;
