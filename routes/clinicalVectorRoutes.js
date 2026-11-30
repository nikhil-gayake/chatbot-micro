const express = require("express");
const db = require("../config/db");
const { getChatSession, getChatSessionByRedisId } = require("../services/chatService");
const { AuthorizationError, isUuid } = require("../services/authorizationService");
const {
  buildAuthorizedPracticeContext,
  authorizePatientInContext,
  readDurableEpoch,
} = require("../services/clinicalContextService");
const { runPatientSummaryBackfill } = require("../services/vector/clinicalVectorBackfillService");
const { createRateLimiter } = require("../middleware/rateLimit");

const router = express.Router();
const indexRateLimit = createRateLimiter({
  windowMs: 60 * 1000,
  max: 3,
  message: "Too many indexing requests. Please try again later.",
});

router.post("/backfill", indexRateLimit, async (req, res) => {
  if (process.env.CLINICAL_VECTOR_INDEX_ENABLED !== "true") {
    return res.status(404).json({ success: false, message: "Not found" });
  }
  try {
    const userId = req.user?.id;
    const sessionId = String(req.body?.sessionId || "").trim();
    if (!userId) throw new AuthorizationError(401, "Unauthorized");
    if (!sessionId) return res.status(400).json({ success: false, message: "sessionId is required" });

    const pool = await db.getPool();
    const practiceContext = await buildAuthorizedPracticeContext(pool, req);
    const session = (isUuid(sessionId) ? await getChatSession(sessionId, userId) : null) ||
      await getChatSessionByRedisId(sessionId, userId);
    if (!session?.patient_id) {
      return res.status(404).json({ success: false, message: "Patient chat session not found" });
    }
    const epoch = readDurableEpoch(session);
    const context = await authorizePatientInContext(
      pool, practiceContext, session.patient_id, { epoch },
    );
    const result = await runPatientSummaryBackfill(pool, context, {
      restart: req.body?.restart === true,
      batchSize: 10,
      maxBatches: 2,
    });
    const current = await getChatSession(session.id, userId);
    if (!current || current.patient_id !== session.patient_id ||
        readDurableEpoch(current) !== epoch) {
      return res.status(409).json({
        success: false, message: "Clinical context changed during indexing",
      });
    }
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return res.status(error.status || 403).json({ success: false, message: error.message });
    }
    return res.status(500).json({ success: false, message: "Indexing failed" });
  }
});

module.exports = router;
