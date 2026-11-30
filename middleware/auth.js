const jwt = require("jsonwebtoken");
const { isAllowedChatbotUser } = require("../utils/roles");

/**
 * JWT auth middleware — compatible with Tiamd-plus-backend/middleware/auth.js.
 * Verifies Bearer tokens signed with the shared JWT_SECRET.
 * Rejects portal/PATIENT tokens; allows staff roles from mapRoles.
 * Sets req.user to the decoded payload ({ id, email, roles, ... }).
 * Never trusts client-supplied userId for identity.
 */
const authMiddleware = (req, res, next) => {
  try {
    const secret = process.env.JWT_SECRET;

    if (!secret) {
      console.error("JWT_SECRET is not configured");
      return res.status(500).json({
        success: false,
        message: "Authentication is not configured",
      });
    }

    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const token = authHeader.slice(7).trim();

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const decoded = jwt.verify(token, secret);

    if (!decoded || !decoded.id) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token",
      });
    }

    if (!isAllowedChatbotUser(decoded)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden",
      });
    }

    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({
      success: false,
      message: "Invalid or expired token",
    });
  }
};

module.exports = authMiddleware;
