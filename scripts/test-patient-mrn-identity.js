/**
 * Regression: worklist MRN must appear in authorized patient identity answers.
 *
 * Usage: node scripts/test-patient-mrn-identity.js
 */
require("dotenv").config();
process.env.INTENT_USE_GEMINI = "0";

const {
  extractPatientQueryDeterministic,
} = require("../utils/patientSearch");
const {
  detectDemographicQuestion,
} = require("../services/clinicalQuestionUnderstanding");
const {
  formatDemographicAnswer,
  calendarDateYmd,
  projectDemographicPatient,
} = require("../utils/patientUtils");
const {
  readAuthorizedPatientDemographics,
} = require("../utils/patientFetch");
const { createClinicalContext } = require("../services/clinicalContextService");
const {
  resolveNamedWorklistTarget,
} = require("../services/actions/namedWorklistTargetResolver");
const {
  buildCollectionRef,
} = require("../services/practiceWorklistService");

const results = [];
const pass = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(
    `${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`,
  );
};

const practiceId = "11111111-1111-4111-8111-111111111111";
const patientId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const encounterId = "eb0751a9-9930-426a-b9c3-d2f31cbb5381";
const worklistMrn = "MRN00123470";

function context(overrides = {}) {
  return createClinicalContext({
    actorId: "44444444-4444-4444-8444-444444444444",
    practiceId,
    patientId,
    encounterId,
    epoch: 1,
    ...overrides,
  });
}

function mockPool(handler) {
  return {
    async execute(sql, params) {
      return handler(String(sql), params || []);
    },
  };
}

async function run() {
  console.log("\n=== Patient MRN identity regression ===\n");

  pass(
    "1 select patient name extracts Matthew Clark",
    extractPatientQueryDeterministic("Select patient name Matthew Clark")
      .name === "Clark, Matthew",
    JSON.stringify(
      extractPatientQueryDeterministic("Select patient name Matthew Clark"),
    ),
  );

  pass(
    "2 does not parse 'patient name' as First Last wrongly",
    extractPatientQueryDeterministic("Select patient name Matthew Clark")
      .name !== "Matthew, name",
  );

  pass(
    "3 provide MRN for this patient is demographic",
    detectDemographicQuestion("Provide me the MRN for this patient")
      ?.field === "mrn",
  );

  pass(
    "4 give MRN for Matthew Clark is demographic",
    detectDemographicQuestion("Give me MRN for Matthew Clark")?.field ===
      "mrn",
  );

  pass(
    "5 currently selected patient name is demographic",
    detectDemographicQuestion(
      "What is the name of the currently selected patient?",
    )?.field === "name",
  );

  {
    // patients.mrn empty — encounter mrn available (worklist source)
    const pool = mockPool((sql, params) => {
      if (/assertPatientInPractice|user_practice|FROM public\.locations/i.test(sql)) {
        return [[{ ok: 1 }]];
      }
      if (/FROM public\.patients p/i.test(sql) && /COALESCE/i.test(sql)) {
        pass(
          "6 identity SQL joins practice-scoped encounter MRN",
          /encounters e/i.test(sql) &&
            /l\.practice_id/i.test(sql) &&
            params.includes(practiceId) &&
            params.includes(patientId),
        );
        return [
          [
            {
              id: patientId,
              first_name: "Matthew",
              last_name: "Clark",
              dob: "1993-09-11",
              gender: "Male",
              mrn: worklistMrn,
            },
          ],
        ];
      }
      throw new Error(`unexpected sql: ${sql.slice(0, 120)}`);
    });

    const row = await readAuthorizedPatientDemographics(pool, context(), {
      recheckOwnership: false,
    });
    pass(
      "7 demographics returns worklist MRN when patients.mrn blank",
      row?.mrn === worklistMrn,
      row?.mrn,
    );

    const answer = formatDemographicAnswer(
      { field: "mrn", label: "MRN" },
      row,
      calendarDateYmd(),
    );
    pass(
      "8 MRN answer includes MRN00123470",
      answer === `The patient's MRN is ${worklistMrn}.`,
      answer,
    );

    const projected = projectDemographicPatient(row);
    pass(
      "9 projected patient context carries MRN",
      projected?.mrn === worklistMrn,
    );
  }

  {
    const pool = mockPool((sql) => {
      if (/FROM public\.patients p/i.test(sql)) {
        return [
          [
            {
              id: patientId,
              first_name: "Matthew",
              last_name: "Clark",
              dob: "1993-09-11",
              gender: "Male",
              mrn: null,
            },
          ],
        ];
      }
      throw new Error(sql.slice(0, 80));
    });
    const row = await readAuthorizedPatientDemographics(pool, context(), {
      recheckOwnership: false,
    });
    const answer = formatDemographicAnswer(
      { field: "mrn", label: "MRN" },
      row,
      calendarDateYmd(),
    );
    pass(
      "10 genuine null MRN reports not documented",
      /not documented/i.test(answer),
      answer,
    );
  }

  {
    const collectionRef = buildCollectionRef({
      filters: { dos: "2026-12-02" },
      encounterIds: [encounterId],
      total: 1,
      practiceId,
      items: [
        {
          encounterId,
          patientId,
          patientName: "Matthew Clark",
          mrn: worklistMrn,
          dateOfService: "2026-12-02",
          visitStatus: "Not Seen",
        },
      ],
    });
    const named = resolveNamedWorklistTarget({
      prompt: "Select patient name Matthew Clark",
      collectionRef,
      clinicalContext: createClinicalContext({
        actorId: "u1",
        practiceId,
      }),
    });
    pass(
      "11 select patient resolves worklist Matthew + MRN",
      named.status === "worklist_unique" &&
        named.patientId === patientId &&
        named.encounterId === encounterId &&
        named.match?.mrn === worklistMrn,
      `${named.status}:${named.encounterId}`,
    );
  }

  {
    const jenniferId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const jenniferEnc = "14514f76-9dec-4d1d-9a3e-d4cdb0cf39c4";
    const collectionRef = buildCollectionRef({
      filters: { dos: "2026-12-02" },
      encounterIds: [encounterId, jenniferEnc],
      total: 2,
      practiceId,
      items: [
        {
          encounterId,
          patientId,
          patientName: "Matthew Clark",
          mrn: worklistMrn,
          dateOfService: "2026-12-02",
        },
        {
          encounterId: jenniferEnc,
          patientId: jenniferId,
          patientName: "Jennifer Robinson",
          mrn: "MRN00123499",
          dateOfService: "2026-12-02",
        },
      ],
    });
    const switched = resolveNamedWorklistTarget({
      prompt: "Select patient name Jennifer Robinson",
      collectionRef,
      clinicalContext: context(),
    });
    pass(
      "12 switch to Jennifer does not keep Matthew MRN",
      switched.patientId === jenniferId &&
        switched.match?.mrn === "MRN00123499",
      switched.match?.mrn,
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(
    `\n=== SUMMARY: ${results.length - failed.length}/${results.length} passed ===\n`,
  );
  if (failed.length) process.exitCode = 1;
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
