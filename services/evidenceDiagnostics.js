// Request-scoped retrieval counts. Disabled unless EVIDENCE_TRACE or
// GEMINI_USAGE_TRACE is "1". Never stores note text or patient identifiers.

const { AsyncLocalStorage } = require("node:async_hooks");

const storage = new AsyncLocalStorage();

function evidenceTraceEnabled() {
  return process.env.EVIDENCE_TRACE === "1" || process.env.GEMINI_USAGE_TRACE === "1";
}

function currentCall() {
  const store = storage.getStore();
  if (!store || !store.rejected) return null;
  return store;
}

function noteReject(reason, count = 1) {
  const call = currentCall();
  if (!call || !reason) return;
  const amount = Number(count);
  call.rejected[reason] = (call.rejected[reason] || 0) + (Number.isFinite(amount) && amount > 0 ? amount : 1);
}

function noteRetrieval(partial) {
  const call = currentCall();
  if (!call || !partial) return;
  if (partial.method) call.method = String(partial.method);
  if (partial.candidates != null) call.candidates = partial.candidates;
  if (partial.accepted != null) call.accepted = partial.accepted;
}

function beginRequest() {
  return { calls: [] };
}

function runTraced(bucket, fn) {
  return storage.run(bucket, fn);
}

function beginCall(tool) {
  const bucket = storage.getStore();
  if (!bucket || !Array.isArray(bucket.calls)) return null;
  const call = {
    tool: tool || "unknown",
    method: null,
    durationMs: 0,
    candidates: null,
    accepted: null,
    rejected: {},
  };
  bucket.calls.push(call);
  return call;
}

function runCall(call, fn) {
  if (!call) return fn();
  return storage.run(call, fn);
}

module.exports = {
  evidenceTraceEnabled,
  noteReject,
  noteRetrieval,
  beginRequest,
  runTraced,
  beginCall,
  runCall,
};
