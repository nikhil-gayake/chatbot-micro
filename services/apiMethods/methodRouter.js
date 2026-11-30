// =====================================================
// LLM method router (catalog-driven)
// =====================================================
// Pick which registered API method the clinician wants.
// Adding a method = registerMethod({ name, description, payloadSchema })
// — no new keyword lists required.
//
// Cascade:
// 1) Optional method.fastMatch(prompt) if provided
// 2) Gemini chooses from closed catalog of method names + slots
// 3) Caller still prepare → ask-missing → preview → confirm

const { runChatEngine } = require("../aiChatEngine");
const { listMethods, getMethod } = require("./methodRegistry");
const { logInfo, logError } = require("../../utils/safeLog");

function buildMethodCatalog(methods = listMethods()) {
  return methods
    .filter((m) => m && m.chatRoutable !== false)
    .map((m) => ({
      name: m.name,
      title: m.title || m.name,
      description: m.description || "",
      write: Boolean(m.writeCapable || m.requiresConfirm),
      required: Array.isArray(m.payloadSchema?.required)
        ? m.payloadSchema.required
        : [],
      properties: Object.keys(m.payloadSchema?.properties || {}),
      backend: m.backend
        ? `${m.backend.method || "?"} ${m.backend.path || ""}`
        : null,
    }));
}

function normalizeMethodKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Exact catalog name, or underscore/punct-insensitive match. */
function resolveCatalogMethodName(candidate, catalog) {
  if (!candidate) return null;
  const names = (catalog || []).map((c) => c.name);
  if (names.includes(candidate)) return candidate;
  const want = normalizeMethodKey(candidate);
  if (!want) return null;
  const hit = names.find((n) => normalizeMethodKey(n) === want);
  return hit || null;
}

function parseJsonObject(text) {
  if (!text) return null;
  try {
    const cleaned = String(text)
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

/**
 * Fast path: any registered method that defines fastMatch(prompt).
 */
function routeByFastMatch(prompt) {
  for (const method of listMethods()) {
    if (typeof method.fastMatch !== "function") continue;
    try {
      const hit = method.fastMatch(prompt);
      if (hit && hit.matched !== false) {
        return {
          methodName: method.name,
          payload: hit.payload || {},
          confidence: typeof hit.confidence === "number" ? hit.confidence : 0.95,
          source: "rules",
        };
      }
    } catch {
      // ignore per-method fastMatch errors
    }
  }
  return null;
}

/**
 * Gemini picks one method name from the catalog (or none).
 */
async function routeByLlm(prompt, catalog) {
  if (!catalog.length) return null;

  const clipped = String(prompt || "").slice(0, 400);
  const catalogJson = JSON.stringify(catalog, null, 0);
  const classifyPrompt = `
You route a clinician chatbot message to ONE registered backend API method.
Return ONLY JSON (no markdown):
{"methodName":"<exact name from catalog or null>","payload":{},"confidence":0.0,"reason":"short"}

Rules:
- methodName MUST be exactly one catalog "name", or null if none fit.
- payload may include only keys listed in that method's properties / required.
- Infer booleans when clear (seen=true/false). Leave unknown keys out (server will ask).
- Status questions ("is this seen?") → methodName null (read path, not a write method) UNLESS asking Sidelist status → get_encounter_sidelist_status.
- Note drafting / prepare / summarize WITHOUT save or update → methodName null (chat draft only).
- Save or update clinical note draft / generate and save without signing → save_encounter_clinical_note_draft when in catalog.
- Copy / show original note, summarized note, or attestation for clipboard → get_encounter_note_section_for_copy when in catalog.
- Add/remove/move encounter to/from Sidelist → update_encounter_sidelist_status when in catalog.
- Is this on Sidelist / check Sidelist status → get_encounter_sidelist_status when in catalog.
- Assign/reassign physician or provider to encounter → assign_encounter_provider when in catalog.
- Who is assigned / which physician is assigned → get_encounter_assigned_provider when in catalog.
- List/show available physicians or doctors for assignment → list_practice_providers_for_assignment when in catalog.
- Show/list/extract saved ICD/CPT/HCPCS medical codes for this encounter → get_encounter_medical_codes when in catalog.
- Add ONE exact ICD/CPT code (e.g. add ICD-10 J18.9, add CPT 99223) → add_medical_code_to_encounter when in catalog. Never invent codes from diagnoses.
- Remove/update/edit/delete ICD/CPT/HCPCS codes → methodName null (not registered). Never use get_encounter_medical_codes for mutations.
- Generic diagnosis questions without ICD/CPT/code wording → methodName null.
- Practice worklists without a selected patient:
  - today's / unseen / seen / unassigned / sidelisted encounters → get_practice_encounter_worklist
  - unsigned / pending / no-note worklists → get_practice_note_worklist
  - how many / counts → get_practice_worklist_summary
- Meds / labs / orders questions → methodName null.
- Do not invent method names.

Catalog:
${catalogJson}

Message:
"""${clipped.replace(/"/g, "'")}"""
`.trim();

  const raw = await runChatEngine(classifyPrompt);
  const parsed = parseJsonObject(raw);
  if (!parsed) return null;

  const methodNameRaw =
    parsed.methodName == null || parsed.methodName === "null"
      ? null
      : String(parsed.methodName).trim();
  if (!methodNameRaw) return null;

  // Gemini sometimes drops underscores — resolve against catalog loosely
  const methodName = resolveCatalogMethodName(methodNameRaw, catalog);
  if (!methodName) {
    logInfo("methodRouter.reject_unknown", { methodName: methodNameRaw });
    return null;
  }

  const confidence = Number(parsed.confidence);
  const conf = Number.isFinite(confidence)
    ? Math.min(1, Math.max(0, confidence))
    : 0.6;
  if (conf < 0.55) return null;

  const method = getMethod(methodName);
  const allowedKeys = new Set(
    Object.keys(method?.payloadSchema?.properties || {}),
  );
  const payload = {};
  if (parsed.payload && typeof parsed.payload === "object") {
    for (const [k, v] of Object.entries(parsed.payload)) {
      if (allowedKeys.has(k) && v !== undefined && v !== null && v !== "") {
        payload[k] = v;
      }
    }
  }

  return {
    methodName,
    payload,
    confidence: conf,
    source: "gemini",
    reason: parsed.reason || null,
  };
}

/**
 * Soft gate — skip LLM when message clearly isn't a method/action ask.
 */
function mightNeedMethodRouting(prompt) {
  const lower = String(prompt || "")
    .toLowerCase()
    .trim();
  if (!lower || lower.length > 280) return false;
  if (
    /^(is|was|has|have|are|were)\b/.test(lower) &&
    !/\b(mark|make|set|update|change)\b/.test(lower)
  ) {
    return false;
  }
  // Action-ish verbs / status words / note summarize / short referents
  if (
    /\b(mark|make|set|update|change|complete|finish|unseen|seen|sign|order|prescribe|assign|reassign|physician|provider|delete|save|write|tick|confirm|summari[sz]e|summuriz|digest|copy|attestation|sidelist|side\s*list|sidelisted|remove|add|move|icd|cpt|hcpcs|coding|codes?)\b/.test(
      lower,
    )
  ) {
    return true;
  }
  if (
    lower.length <= 56 &&
    /\b(it|this|that)(\s+one)?\b/.test(lower) &&
    /\b(do|please|can you|could you|go ahead)\b/.test(lower)
  ) {
    return true;
  }
  return false;
}

/**
 * Route prompt → registered method (rules fastMatch, else LLM catalog).
 * @returns {Promise<null|{methodName,payload,confidence,source}>}
 */
async function routePromptToApiMethod(prompt, options = {}) {
  const useGemini = options.useGemini !== false;
  const force = Boolean(options.force);

  const ruled = routeByFastMatch(prompt);
  if (ruled) {
    logInfo("methodRouter.hit", {
      method: ruled.methodName,
      source: "rules",
    });
    return ruled;
  }

  if (!useGemini) return null;
  if (!force && !mightNeedMethodRouting(prompt)) return null;

  const catalog = buildMethodCatalog();
  if (!catalog.length) return null;

  try {
    const hit = await routeByLlm(prompt, catalog);
    if (hit) {
      logInfo("methodRouter.hit", {
        method: hit.methodName,
        source: "gemini",
        confidence: hit.confidence,
      });
    }
    return hit;
  } catch (err) {
    logError("methodRouter.llm", err);
    return null;
  }
}

module.exports = {
  buildMethodCatalog,
  mightNeedMethodRouting,
  routeByFastMatch,
  routePromptToApiMethod,
  resolveCatalogMethodName,
  normalizeMethodKey,
};
