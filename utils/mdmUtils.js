// =====================================================
// MDM UTILS
// =====================================================
// Medical Decision Making helpers extracted from aiController.js

// =====================================================
// MDM LEVEL CRITERIA (AMA 2021 E&M guidelines)
// =====================================================

const MDM_LEVEL_CRITERIA = {
  1: {
    label: "Level 1 — Minimal (99202 / 99212)",
    problemComplexity:
      "Minimal: Self-limited or minor problem (e.g., cold, insect bite, tinea corporis). Usually 1 problem.",
    dataReviewed:
      "Minimal or none: No independent interpretation of tests; may review results ordered by another provider.",
    riskOfComplication:
      "Minimal: OTC drugs, minor procedures without identified risk factors, rest, bandages.",
    exampleVisits: "Common cold, uncomplicated URI, minor skin rash.",
  },
  2: {
    label: "Level 2 — Low (99203 / 99213)",
    problemComplexity:
      "Low: 2 or more self-limited or minor problems; OR 1 stable chronic illness; OR 1 acute uncomplicated illness or injury.",
    dataReviewed:
      "Limited: Review of prior external notes OR ordering/reviewing results OR independent interpretation of results of a test (lab, radiology) ordered by another provider.",
    riskOfComplication:
      "Low: OTC drugs, minor surgery with no identified risk factors, PT/OT.",
    exampleVisits:
      "Stable hypertension, stable diabetes, UTI, upper respiratory infection with no complications.",
  },
  3: {
    label: "Level 3 — Moderate (99204 / 99214)",
    problemComplexity:
      "Moderate: 1 or more chronic illnesses with exacerbation, progression, or side effects of treatment; OR 2 or more stable chronic illnesses; OR 1 undiagnosed new problem with uncertain prognosis; OR 1 acute illness with systemic symptoms; OR 1 acute complicated injury.",
    dataReviewed:
      "Moderate: Independent interpretation of tests (not ordered by another physician); OR discussion of management with external physician/other QHP; OR independent interpretation of new test ordered by treating physician.",
    riskOfComplication:
      "Moderate: Prescription drug management; minor surgery with identified risk factors; decision about hospitalization; elective major surgery with no identified risk factors.",
    exampleVisits:
      "Poorly controlled diabetes, COPD exacerbation, new chest pain workup, new psychiatric condition.",
  },
  4: {
    label: "Level 4 — High (99205 / 99215)",
    problemComplexity:
      "High: 1 or more chronic illnesses with severe exacerbation, progression, or side effects of treatment; OR 1 acute or chronic illness or injury that poses a threat to life or bodily function.",
    dataReviewed:
      "Extensive: Independent interpretation of tests; AND discussion of management or test interpretation with external physician/QHP or appropriate source; OR independent interpretation of multiple tests ordered by treating physician.",
    riskOfComplication:
      "High: Drug therapy requiring intensive monitoring; elective major surgery with identified risk factors; emergency major surgery; parenteral controlled substances; hospitalization; DNR/comfort care decision.",
    exampleVisits:
      "Severe COPD exacerbation requiring admission, acute MI, new diagnosis of cancer requiring immediate treatment, severe sepsis, drug overdose requiring hospitalization.",
  },
  5: {
    label: "Level 5 — Straightforward/Transitional (99211 / Established only)",
    problemComplexity:
      "Straightforward: Minimal problems, usually does not require physician presence.",
    dataReviewed: "Minimal or none.",
    riskOfComplication: "Minimal.",
    exampleVisits:
      "Blood pressure check, simple dressing change, nurse visit without physician involvement.",
  },
};

// =====================================================
// EXTRACT MDM LEVEL
// =====================================================

/**
 * Extracts the requested MDM complexity level (1-5) from the user prompt.
 * Supports numeric, roman numeral, and word forms.
 * Returns a number 1-5 or null if not found.
 */
function extractMdmLevel(prompt) {
  const lower = prompt.toLowerCase();

  // Numeric: "level 4", "level4", "mdm 4", "mdm level 4"
  const numericMatch = lower.match(
    /\b(?:mdm|medical\s+(?:decision\s+making|complexity))?[\s-]*level[\s-]*([1-5])\b/,
  );
  if (numericMatch) return parseInt(numericMatch[1], 10);

  // Roman numeral: "level iv", "level II"
  const romanMatch = lower.match(
    /\b(?:mdm|medical\s+(?:decision\s+making|complexity))?[\s-]*level[\s-]*(i{1,3}v?|iv|v)\b/i,
  );
  if (romanMatch) {
    const roman = romanMatch[1].toLowerCase();
    const romanMap = { i: 1, ii: 2, iii: 3, iv: 4, v: 5 };
    if (romanMap[roman] !== undefined) return romanMap[roman];
  }

  // Word form: "level one", "level four"
  const wordMatch = lower.match(
    /\b(?:mdm|medical\s+(?:decision\s+making|complexity))?[\s-]*level[\s-]*(one|two|three|four|five)\b/i,
  );
  if (wordMatch) {
    const wordMap = { one: 1, two: 2, three: 3, four: 4, five: 5 };
    return wordMap[wordMatch[1].toLowerCase()];
  }

  // Bare number right after MDM keyword: "mdm 3", "medical complexity 4"
  const bareMatch = lower.match(
    /\b(?:mdm|medical\s+complexity)\s+([1-5])\b/,
  );
  if (bareMatch) return parseInt(bareMatch[1], 10);

  return null;
}

// =====================================================
// BUILD MDM LEVEL INSTRUCTIONS
// =====================================================

/**
 * Builds the MDM instruction block to inject into the AI context.
 * If a specific level is requested, it provides exact AMA 2021 criteria.
 */
function buildMdmLevelInstructions(prompt) {
  const level = extractMdmLevel(prompt);

  const isMdmRequest = /\b(mdm|medical\s+(?:decision\s+making|complexity))\b/i.test(prompt);
  const isLevelRequest = /\blevel\s*[1-5ivone-five]/i.test(prompt);

  if (!isMdmRequest && !isLevelRequest) return "";

  if (!level) {
    return `

==================================================
MDM / MEDICAL COMPLEXITY INSTRUCTIONS
==================================================

The user has requested a Medical Decision Making (MDM) or Medical Complexity note.

MDM has 4 complexity levels per AMA 2021 E&M guidelines:
- Level 1 (Minimal): Minor/self-limited problems, minimal data, minimal risk
- Level 2 (Low): 1 stable chronic illness or acute uncomplicated problem
- Level 3 (Moderate): Chronic illness with exacerbation OR new uncertain diagnosis
- Level 4 (High): Severe illness threatening life or bodily function

For EACH MDM note you MUST document all 3 pillars:
1. PROBLEM COMPLEXITY — nature, number, and severity of the problems
2. AMOUNT AND COMPLEXITY OF DATA — tests reviewed, notes reviewed, independent interpretations
3. RISK OF COMPLICATIONS — risk of the presenting problem AND treatment risk

Justify the level with specific clinical reasoning from the patient data.

`;
  }

  const criteria = MDM_LEVEL_CRITERIA[level];
  if (!criteria) return "";

  return `

==================================================
MDM LEVEL INSTRUCTION — ${criteria.label}
==================================================

The user has explicitly requested a ${criteria.label} Medical Decision Making note.

YOU MUST generate a note that accurately reflects the following AMA 2021 E/M criteria:

PROBLEM COMPLEXITY:
${criteria.problemComplexity}

DATA REVIEWED:
${criteria.dataReviewed}

RISK OF COMPLICATION AND/OR MORBIDITY OR MORTALITY:
${criteria.riskOfComplication}

TYPICAL PRESENTATIONS (for clinical framing reference):
${criteria.exampleVisits}

MANDATORY MDM DOCUMENTATION REQUIREMENTS:
1. Explicitly state the number and nature of problems addressed.
2. List all data reviewed (labs, imaging, prior notes, external consultations).
3. Clearly state the treatment risk level and justify it.
4. Include clinical reasoning that supports the ${criteria.label} designation.
5. Use appropriate E&M code language in the MDM section.
6. If generating a SOAP note, the Assessment & Plan must contain a dedicated MDM section.

Do NOT downgrade or upgrade the level. Generate content that matches EXACTLY ${criteria.label}.

`;
}

module.exports = {
  MDM_LEVEL_CRITERIA,
  extractMdmLevel,
  buildMdmLevelInstructions,
};
