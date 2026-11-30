// =====================================================
// SAFE LOGGING (no PHI / secrets)
// =====================================================

function requestId(req) {
  return (
    req?.headers?.["x-request-id"] ||
    req?.id ||
    `req_${Date.now().toString(36)}`
  );
}

function safeErrorMessage(err) {
  if (!err) return "unknown_error";
  const name = err.name || "Error";
  const status = err.status || err.statusCode;
  return status ? `${name}(${status})` : name;
}

function logInfo(scope, meta = {}) {
  console.log(
    JSON.stringify({
      level: "info",
      scope,
      ts: new Date().toISOString(),
      ...meta,
    }),
  );
}

function logWarn(scope, meta = {}) {
  console.warn(
    JSON.stringify({
      level: "warn",
      scope,
      ts: new Date().toISOString(),
      ...meta,
    }),
  );
}

function logError(scope, err, meta = {}) {
  console.error(
    JSON.stringify({
      level: "error",
      scope,
      ts: new Date().toISOString(),
      error: safeErrorMessage(err),
      ...meta,
    }),
  );
}

module.exports = {
  requestId,
  safeErrorMessage,
  logInfo,
  logWarn,
  logError,
};
