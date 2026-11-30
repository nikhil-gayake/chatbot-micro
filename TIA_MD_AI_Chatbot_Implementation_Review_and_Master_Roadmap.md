# TIA-MD AI Chatbot – Implementation Review & Master Development Roadmap

**Document purpose:** Consolidate the approved 16-phase development roadmap with the implementation already completed or started in the legacy TIA-MD chatbot and the newer AI Engine V2 demo.

**Document status:** Engineering review and implementation baseline  
**Review date:** 19 November 2026  
**Scope:** Chatbot architecture, clinical data retrieval, AI orchestration, BM25/RAG, document processing, clinical workflows, security, evaluation and production readiness.

> **Important status note:** This document is based on the implementation details, technical audits, demo reports and development discussions shared so far. It is not a fresh inspection of the current Git branch or deployed environment. Treat every `Partial` item as requiring verification against the current code before marking it complete.

---

## 1. Executive Summary

TIA-MD has two generations of chatbot implementation that must be distinguished in the engineering documentation.

1. **Legacy patient-aware chatbot:** An existing `chatbot-microservice` built with Node.js, Express, PostgreSQL, Redis and Gemini. It includes patient resolution, intent-specific handlers, Redis-backed sessions, persistent chat history and clinical-context prompts.
2. **AI Engine V2 demo:** The newer ChatGPT-style chatbot architecture. It introduces a newer conversation model, patient selection and context services, a chat orchestrator, structured intent/routing decisions, Gemini integration and clinical retrieval development.

The newer V2 architecture should be the primary direction. Reuse and consolidate proven legacy capabilities where appropriate; do not rebuild or duplicate them without first checking whether they can be safely adapted.

### Current overall assessment

- The chatbot UI, backend foundation, Gemini integration, patient-context work and clinical BM25 retrieval have been developed.
- Existing TIA-MD backend APIs and adjacent microservices provide reusable functionality for notes, patients, encounters, coding, OCR and files.
- Gemini function-calling support has been started in the shared AI engine architecture.
- Full MCP orchestration, complete vector search, end-to-end clinical actions, comprehensive authorization and production evaluation are not yet established as complete.
- The current system must **not** be described as production-ready until the security and clinical workflow gates in this document have passed.

---

## 2. Technology Stack and Existing Components

| Layer | Technology / component | How it is used |
|---|---|---|
| Frontend | React, Vite, Material UI | Chat UI, conversation sidebar, patient selection and chat history |
| Backend runtime | Node.js, Express | Chat APIs, request handling, orchestration and integration with existing services |
| Database | PostgreSQL | Patient/clinical records, conversations, messages and retrieval indexes |
| Database access | `pg` and parameterized SQL | Query existing TIA-MD tables and chatbot data; the main backend uses raw SQL rather than Sequelize in the inspected architecture |
| AI SDK | Google `@google/genai` | Shared Gemini client integration |
| AI infrastructure | Vertex AI and Gemini Developer API (GenAI) | Configurable model execution paths |
| Newer V2 model discussed | `gemini-3.5-flash-lite` | Lightweight routing and answer-generation path in the V2 demo configuration |
| Legacy chatbot model | `gemini-2.5-flash` | Existing patient-aware chatbot generation |
| Cache / sessions | Redis with `ioredis` | Legacy session and patient-context caching; Redis also supports existing background jobs |
| Background jobs | BullMQ + Redis | Existing TIA-MD asynchronous jobs; chatbot-specific indexing automation still needs completion |
| Clinical keyword retrieval | Custom Okapi BM25 in Node.js | Patient-scoped search across indexed clinical passages |
| Search prefilter | PostgreSQL `pg_trgm`, SQL text matching | Helps retrieve candidate passages before BM25 scoring; it is not the BM25 ranking algorithm |
| Vector retrieval target | PostgreSQL + `pgvector` | Planned semantic retrieval; extension, embeddings and live search must be verified before claiming implementation |
| OCR / document processing | Existing `OCR-Microservice`, Gemini/Vertex, Multer | Image/PDF OCR and extraction services that can be integrated through a secure backend boundary |
| Clinical note generation | Existing `notes-builder` | Gemini-based clinical note generation and summarization |
| Main clinical APIs | `Tiamd-plus-backend` | Existing patient, encounter, note, coding, file, provider and practice business logic |

### 2.1 Important database access correction

The roadmap should say **“PostgreSQL SQL queries and existing backend services/APIs”**, not “SQL/Sequelize”, unless a particular chatbot module is confirmed to use Sequelize. The inspected main TIA-MD backend uses PostgreSQL through `pg` and raw SQL and does not have a Sequelize model layer in the examined architecture.

---

## 3. Legacy Chatbot – What Already Existed

The legacy `chatbot-microservice` is a patient-aware conversational layer. It should be treated as a source of reusable implementation, not as proof that the newer V2 system has every feature already integrated.

### 3.1 Legacy architecture and files

| Component | Responsibility |
|---|---|
| `aiController.js` | Handles chat requests and session CRUD |
| `questionRouter.js` | Keyword-based intent classification |
| `noteHandler.js` | Clinical note prompts and generation flow |
| `clinicalHandler.js` | Clinical questions and answers |
| `dischargeHandler.js` | Discharge-related questions |
| `analyticsHandler.js` | Encounter analytics questions |
| `patientSearch.js` | Extracts patient identifiers from a prompt and searches PostgreSQL |
| `patientFetch.js` | Retrieves patient demographics, encounters and clinical data |
| `patientUtils.js` | Patient/date/note formatting helpers |
| `mdmUtils.js` | MDM prompt support and AMA 2021 MDM criteria |
| `sessionService.js` | Redis session and patient cache, with in-memory fallback |
| `chatService.js` | Persistent PostgreSQL chat sessions and messages |
| `aiChatEngine.js` | Chooses Vertex or GenAI execution path |
| `aiChatVertexService.js` | Vertex Gemini generation |
| `aiChatGenService.js` | Gemini Developer API generation |
| Prompt modules | Shared identity and note, clinical, discharge and analytics prompts |

### 3.2 Legacy intent categories

The older keyword router supports these categories:

- `NOTE`
- `DISCHARGE`
- `ANALYTICS`
- `CLINICAL_QA`
- `GENERAL` (fallback)

The router sends each question to the matching handler and prompt builder. This is an early form of intent-based context selection and token optimization.

### 3.3 Legacy session and storage design

**Redis (hot session store):**

- `session:{uuid}` – session metadata, patient ID, recent history and database session reference.
- `patient:{patientId}` – cached patient payload, encounters, notes, transcripts and compressed summary.
- The documented legacy session TTL was two hours.
- An in-memory `Map` fallback exists when Redis is unavailable.

**PostgreSQL (durable chat history):**

- `chatbot_sessions` – session, patient, creator, Redis session ID and timestamps.
- `chatbot_messages` – session ID, role, content and creation time.

Legacy behavior can restore a Redis-expired conversation from PostgreSQL and rehydrate the Redis session. This behavior should be tested in the current runtime before being relied upon.

### 3.4 Legacy API routes documented

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/ai/generate-with-history` | Main patient-aware chat flow |
| `POST` | `/api/ai/ask` | Stateless prompt to Gemini |
| `GET` | `/api/ai/chat-sessions` | List conversations |
| `GET` | `/api/ai/chat-session/:sessionId` | Retrieve one conversation and its messages |
| `DELETE` | `/api/ai/chat-session/:sessionId` | Delete a conversation subject to ownership logic |
| `POST` | `/get-ai-response` | Legacy root-level chat endpoint |

### 3.5 Legacy patient-resolution flow

1. If `patientId` is supplied, the legacy flow uses it as the patient selection input.
2. Otherwise, `extractPatientQuery(prompt)` extracts name, DOB, MRN or patient ID.
3. `findPatients(...)` searches patient/encounter data.
4. If there are multiple matches, the API returns patient options for the user to select.
5. `fetchFullPatientData(...)` loads the selected patient's data and can cache it.
6. The request is routed to the matching intent handler.

**Security requirement:** A client-supplied `patientId` is only a selection value. It is not proof of authorization. Every patient lookup must be authorized against the authenticated user and permitted practice scope on the server.

---

## 4. AI Engine V2 Demo – Newer Implementation

The newer V2 implementation is the target architecture for continued development.

### 4.1 V2 work implemented or developed

| Component / area | Responsibility and progress |
|---|---|
| Chat interface | ChatGPT-style conversation UI and sidebar |
| Conversation management | Create/open conversations and associate them with patient context |
| `chat_conversations` | Newer conversation metadata table discussed/used in V2 |
| `chat_messages` | Newer conversation message table discussed/used in V2 |
| `chat_working_memory` | Newer patient/conversation working-memory table discussed/used in V2 |
| Patient selection | Select a patient and support switching the active patient context |
| `patientSelectionService` | Resolves and manages selected-patient context |
| `patientContextService` | Retrieves patient-related context for the current request |
| `patientContextFormatter` | Formats clinical context for model consumption |
| `chatMemoryService` | Manages working memory and patient association |
| `chatOrchestrator` | Coordinates routing, retrieval and answer-generation steps |
| `genericAnswerService` | Generates an answer using the supplied context |
| Shared Gemini engine | Configurable Vertex and GenAI clients using `@google/genai` |
| Function-calling foundation | Initial tool/function-calling support added to the shared Gemini service path; the complete clinical tool registry and execution safeguards remain to be verified |
| Clinical BM25 integration | Patient-scoped clinical passages can be attached to the model context through the context-building path |

### 4.2 Newer V2 routing concept

The newer routing design aims to identify:

- Whether the question is generic or patient-specific.
- Whether structured database retrieval is required.
- Whether clinical document search is required.
- Patient, encounter, timeframe and clinical entities.
- Whether a patient or other reference is ambiguous.
- The next intended operation, such as a database query, document retrieval or tool call.

Example routing fields discussed in the demo include `requiresDatabase`, `requiresDocumentSearch`, extracted entities and a next-action value such as `QUERY_DATABASE`.

**Important:** A classification result such as `requiresDatabase: true` or `QUERY_DATABASE` is a routing decision, not evidence that a SQL query has executed. The orchestrator must invoke the relevant retrieval service, validate the result and pass the retrieved data to answer generation. Demo logs that state no database or document search ran in the classification phase must not be used as proof of successful retrieval.

### 4.3 V2 persistence versus legacy persistence

The newer V2 schema discussed is:

- `chat_conversations`
- `chat_messages`
- `chat_working_memory`

The legacy schema is:

- `chatbot_sessions`
- `chatbot_messages`

Do not silently mix these two designs or create a third parallel history store. Confirm the canonical schema, ownership model, patient association, migration strategy and cleanup behavior. If legacy conversations must remain accessible, provide an explicit migration or compatibility layer.

---

## 5. Existing TIA-MD Services and Reuse Boundaries

The chatbot should reuse existing business logic through secure backend APIs or service adapters rather than reimplementing clinical operations inside Gemini prompts.

| Existing service / module | Existing responsibility | Chatbot integration direction |
|---|---|---|
| `Tiamd-plus-backend` | Auth, patients, encounters, notes, coding, files, providers, practices and related workflows | Primary trusted business-logic boundary; use authenticated APIs or internal service adapters |
| `notes-builder` | Gemini-based note generation and summarization | Integrate behind a trusted backend/orchestrator boundary; do not expose its unauthenticated endpoint directly to the model |
| `OCR-Microservice` | Image/PDF OCR and patient document extraction | Integrate through a secure upload and authorization flow |
| Existing coding UI/catalog integration | ICD/CPT search and coding workflows | Move required catalog access and note extraction logic behind backend services where needed |
| Existing file APIs | Upload, patient documents and file sharing | Reuse after verifying owner, recipient, practice and file permissions |
| Existing BullMQ workers | Note summarization and other asynchronous work | Reuse queue infrastructure where suitable; do not add a second queue product without a demonstrated need |
| `Tia-conversational-ai` | Audio transcription / speech-to-text | Optional integration for voice input; separate from core text-chat retrieval |

### 5.1 Existing-service security cautions from the API discovery audit

- The main clinical backend has JWT middleware on protected routes and derives the authenticated user context from the bearer token.
- Role/permission enforcement is not uniform across all inspected backend routes; frontend permission flags alone are not sufficient.
- The legacy chatbot audit found that its endpoints trusted `userId` in request parameters/body and did not verify a JWT.
- The inspected OCR and notes-builder services did not have their own authentication middleware.
- Most inspected Front Office routes were mounted without JWT, except for a specific eligibility path.
- The chatbot audit found no outbound HTTP integration from the inspected legacy chatbot to the main backend, notes-builder, OCR or calling microservice.

Do not expose unauthenticated microservices or Front Office routes directly as Gemini/MCP tools. Use a secured gateway or backend adapter and enforce the logged-in user's authorization at the point of execution.

---

## 6. The 16-Phase Development Roadmap with Actual Status

### Status definitions

| Status | Meaning |
|---|---|
| `Implemented – needs hardening` | Core implementation exists, but coverage, authorization, reliability or validation remains |
| `Partial` | Some components or paths exist; end-to-end functionality is not complete |
| `Existing service – integration pending` | Functionality exists elsewhere in TIA-MD but is not fully integrated into the chatbot |
| `Planned` | Target design or analysis exists, but implementation is not established |
| `Blocked / release gate` | Must be completed before a production release involving clinical data or actions |

| Phase | Phase name | Actual implementation / technologies used | Remaining work | Status |
|---:|---|---|---|---|
| **0** | Security Foundation | Main backend JWT authentication exists. Some existing routes contain role checks. | Add/verify chatbot JWT verification; derive user identity from verified claims; enforce RBAC, tenant/practice/patient scope on every read and write; protect retrieval/index routes; secure service-to-service calls; add audit context and negative authorization tests. | **Blocked / release gate** |
| **1** | Chatbot Fundamentals & Intent Classification | Legacy keyword router supports NOTE, DISCHARGE, ANALYTICS, CLINICAL_QA and GENERAL. V2 develops structured Gemini-based intent/entity/routing decisions. | Finalize routing schema; handle ambiguity and missing details; distinguish generic, SQL, document search and action requests; add deterministic fallback and routing evaluations. | **Partial** |
| **2** | Patient Context & Session Management | Legacy Redis sessions, in-memory fallback and PostgreSQL `chatbot_sessions`/`chatbot_messages`; V2 patient selection, switching, conversation history and working-memory design. | Select the canonical V2 persistence schema; implement ownership checks, patient-switch resets, follow-up reference resolution, Redis recovery and cache invalidation tests. | **Partial** |
| **3** | Direct Database Retrieval | Existing patient search/fetch and SQL access to patients, encounters, clinical notes and transcription sessions; V2 patient-context services and formatting. | Complete and test retrieval for latest progress notes, original/final notes, vitals, medications, diagnoses, lab results and imaging; add scope filters, source IDs, timestamps and empty/missing-data handling. | **Partial** |
| **4** | Gemini Function Calling | Shared `@google/genai` engine with Vertex/GenAI paths; initial function/tool-calling support added. | Complete tool schemas, parameter validation, execution adapters, authorization, timeouts, retries, idempotency, tool-result handling and clinician-confirmation requirements. | **Initial implementation / Partial** |
| **5** | MCP Integration | Existing API discovery and MCP tool mapping for patient, note, coding, encounter and file scenarios. | Implement an MCP server/tool registry, authenticated transport, scoped tool execution, schemas, approvals, audit logging and integration tests. | **Planned** |
| **6** | Document & File Processing | Existing OCR Microservice, Gemini/Vertex OCR, PDF/image parsing and notes-builder generation/summarization. | Secure chatbot upload integration, document ownership and access, OCR validation, normalization, chunking, metadata, storage, indexing and document retrieval. | **Existing service – integration pending** |
| **7** | BM25-Based Retrieval | Custom Node.js Okapi BM25; `clinical_bm25_passages`; `clinical_bm25_corpus_stats`; passage extraction; query expansion; optional RRF; `pg_trgm` candidate prefilter; chatbot context attachment. | Complete all-patient/session backfill, automatic enqueue on note lifecycle changes, run worker, add reconciliation, transaction-safe passage replacement, fix known indexing gaps and enforce real JWT/practice authorization. | **Implemented – needs hardening** |
| **8** | Vector Search & Embeddings | PostgreSQL/pgvector, embedding model and dimensionality options have been investigated. | Confirm target RDS extension support/permissions; enable extension; finalize embedding model/dimension; generate/store embeddings; implement incremental updates, deletion/re-embedding and scoped similarity search. | **Planned / investigation** |
| **9** | Hybrid RAG & Reranking | BM25 retrieval and optional rank-fusion work exist; vector retrieval is not established as complete. | Integrate BM25 + vector candidates; deduplicate and fuse; add/validate reranking; preserve patient/practice scope; measure relevance and latency. | **Partial – depends on Phase 8** |
| **10** | Context Building & Multi-Tool Orchestration | V2 `chatOrchestrator`, patient context services/formatter, `genericAnswerService`, `attachPatientClinicalContext` and BM25-to-Gemini context path. | Complete query decomposition, multiple retrieval/tool calls, context budgeting, conflict handling, tool-loop limits, patient switching safeguards and structured source tracking. | **Partial** |
| **11** | Clinical Intelligence & Medical Coding | Existing note-builder, summary generation, structured extraction work and coding UI/catalog integrations. Signed-note extraction and DrFirst/Rcopia matching work have also been discussed. | Complete chatbot note workflows, structured extraction, server-side code extraction, terminology/catalog matching, confidence handling, draft persistence and clinical validation. Verify external integration readiness; do not assume DrFirst is functional from configuration alone. | **Partial / existing service reuse** |
| **12** | Clinical Actions & Workflow Management | Existing APIs for various patient, note, encounter, coding, assignment and file operations have been mapped. | Build authorized tool adapters, precondition checks, idempotency, confirmation UX, audit trails, rollback/compensation and safe lifecycle handling. Never silently finalize/sign/delete/order. | **Planned integration** |
| **13** | Redis Optimization & Background Processing | Legacy Redis caching/session logic and existing BullMQ/Redis workers. BM25 outbox table and optional worker are present in the audited implementation. | Define V2 cache keys/TTL; scope caches by user/practice/patient; implement invalidation; enable and monitor outbox worker; automate indexing; retry/dead-letter and reconcile failed jobs. | **Partial** |
| **14** | Response Grounding & Evaluation | BM25 retrieval benchmarks, demo conversation testing and debugging of unsupported/fabricated responses have been performed. | Add record-level citations, source/section/date references, unsupported-claim checks, calibrated evaluation, extraction/coding test sets, adversarial tests and regression gates. | **Partial** |
| **15** | Production Readiness & Deployment | Existing TIA-MD services and infrastructure exist; V2 architecture is under development. | Complete security review, penetration/authorization tests, clinical safety review, audit verification, load/latency tests, observability, reliability and rollback; deploy only after acceptance gates pass. | **Not production-ready** |

---

## 7. Clinical BM25 – Actual Architecture and Known Gaps

Clinical BM25 is a separate, patient-scoped passage index for clinical chart notes. It is not the same as the educational/document RAG service that uses PostgreSQL `ts_rank_cd`.

### 7.1 Main components

| Layer | Component | Responsibility |
|---|---|---|
| Source of truth | `patients`, `encounters`, `clinical_notes`, `transcription_sessions`, `encounter_final_notes` | Original clinical data |
| Passage index | `clinical_bm25_passages` | Derived searchable clinical passages |
| Corpus statistics | `clinical_bm25_corpus_stats` | BM25 corpus-level statistics |
| Outbox | `clinical_bm25_index_outbox` | Durable index-job requests |
| Extraction | `clinicalPassageExtractor.js` | Normalize, split and create passage records |
| Indexing | `clinicalBm25Indexer.js` | Index a patient and run backfills/rebuilds |
| Repository | `clinicalBm25Repository.js` | Store and load passages/statistics |
| Scoring | `clinicalBm25Scorer.js` | Custom Okapi BM25 scoring in Node.js |
| Search | `clinicalBm25SearchService.js` | Query expansion, candidate retrieval, filtering, scoring and caching |
| Chat context | `contextBuilder.attachPatientClinicalContext` | Adds retrieved passages to Gemini clinical context |

### 7.2 Search algorithm and passage handling

- Ranking uses custom Okapi BM25 in Node.js (`scoreOkapiBm25`, IDF and `k1`/`b` parameters).
- SQL `ILIKE` and/or `websearch_to_tsquery` can be used as a candidate prefilter; they are not the final BM25 ranking method.
- `pg_trgm` GIN indexing is an optional aid for text candidate filtering.
- Query expansion and hybrid rank fusion (RRF) are optional features.
- The search path supports patient filtering and optional practice filtering. Patient filtering is enforced in the query and defended again in the context-building path.
- `note_status` is metadata for the model in the audited design, not a hard exclusion rule.
- The chatbot can attach retrieved passages to patient clinical context and pass that context to Gemini.
- Typical extraction defaults documented: approximately 1,200 characters per passage and 150 characters overlap.
- Documented source weights: summary 1.2, raw transcript 0.45, session final 1.1 and encounter final 1.5.
- Passage text is normalized and hashed for change detection.

### 7.3 Index population and refresh gaps

The BM25 audit identified the following issues in the inspected code:

1. Backfill is patient-limited (default 25, hard cap 500 per call) and does not have keyset pagination/continuation.
2. Note create/update/delete paths were not found to enqueue BM25 indexing automatically.
3. The outbox and worker exist, but the worker is opt-in through `CLINICAL_BM25_OUTBOX_WORKER=true`.
4. No note-lifecycle enqueue hook was found in the inspected repository.
5. Passage replacement uses delete-and-insert and was not wrapped in one transaction in the audited implementation.
6. The audit identified an `includeRaw` options-plumbing mismatch to correct.
7. BM25 search/index HTTP routes did not have real JWT/practice authorization in the audited implementation.

### 7.4 Required BM25 remediation sequence

1. Capture a coverage baseline: eligible sessions versus indexed source records.
2. Implement full, paginated backfill with a continuation cursor or keyset pagination.
3. Wire note create/update/delete and finalization events to the existing outbox.
4. Run the outbox worker continuously in an appropriate worker process.
5. Add periodic reconciliation for missing or hash-mismatched sources.
6. Make replace-by-source transactional and correct the `includeRaw` option wiring.
7. Add real authentication and practice/patient authorization to every search and indexing endpoint.
8. Add an automated test that verifies eligible source coverage after backfill and after new note changes.

Do not introduce a second queue technology unless the existing outbox/BullMQ design demonstrably cannot meet requirements.

### 7.5 Historical BM25 benchmark results

These values were shared during prior development and are **historical results**, not a fresh benchmark:

| Evaluation | Precision@5 | Recall@5 | MRR | Average latency |
|---|---:|---:|---:|---:|
| Earlier evaluation | 0.847 | 0.387 | 0.890 | 672 ms |
| Later broad-query evaluation | 0.952 | 0.157 | Not reported | 1,168 ms |
| Later tight-query evaluation | 0.815 | 0.228 | Not reported | 1,168 ms |

The later broad-query result had high precision but low recall. The search system found relevant passages but missed a significant portion of the expected relevant set. Improve coverage and candidate recall before optimizing only for speed.

---

## 8. Vector Search and Hybrid RAG – Target Design

### 8.1 Vector search target

```text
Clinical source records
        |
        v
Text normalization and chunking
        |
        v
Embedding generation
        |
        v
PostgreSQL + pgvector
        |
        v
Patient/practice-scoped similarity search
        |
        v
Relevant semantic passages
```

Before declaring Phase 8 complete, verify all of the following in the target environment:

- `pgvector` is supported and the extension can be enabled by the required database role.
- The embedding model and vector dimensions are finalized and stored consistently.
- Embeddings are generated for the intended clinical source types.
- Patient, practice and tenant filters are enforced in the retrieval query.
- New/updated/deleted clinical records trigger incremental re-embedding or cleanup.
- Backfill, retry, monitoring and reconciliation are implemented.
- Retrieval relevance and latency are measured against a test set.

### 8.2 Hybrid retrieval target

```text
                         User question
                              |
                    +---------+---------+
                    |                   |
                    v                   v
               BM25 search        Vector search
                    |                   |
                    +---------+---------+
                              |
                              v
                     Candidate fusion
                              |
                              v
                         Reranking
                              |
                              v
                 Patient-scoped evidence set
                              |
                              v
                     Context construction
                              |
                              v
                         Gemini answer
```

The existing optional RRF work is a useful foundation, but it does not make the full hybrid pipeline complete without working vector retrieval and validated reranking.

---

## 9. Clinical Intelligence and Workflow Actions

Separate **generating a recommendation/draft** from **committing a change to the medical record**. Gemini must not directly mutate the database. All writes must pass through validated backend business logic.

### 9.1 Scenario-to-capability mapping

| # | Clinical/chatbot scenario | Existing reusable capability | Required chatbot work |
|---:|---|---|---|
| 1 | Generate a new clinical note | `notes-builder` generation and main notes APIs | Secure generation adapter, encounter context, preview and save workflow |
| 2 | Update an existing clinical note | Main notes CRUD APIs | Load correct note, validate edits and apply only to an authorized note |
| 3 | Modify original and summarized notes | Note APIs and transcription-session data | Preserve original/finalization rules, versioning and audit trail |
| 4 | Add a patient using OCR and conversation | OCR service and patient APIs | Secure OCR gateway, conversational field collection, duplicate check and confirmed patient creation |
| 5 | Add medical coding | Coding APIs and catalog search integration | Backend catalog/search adapter, code validation and draft creation |
| 6 | Extract medical codes from final notes | Some extraction logic exists in frontend | Implement/test server-side extraction and terminology matching |
| 7 | Mark notes seen/unseen | Encounter/note endpoints | Scope checks, explicit action and audit record |
| 8 | Sign/unsigned notes | Existing note/encounter endpoints | Verify lifecycle semantics, require explicit clinician confirmation and log actor/reason |
| 9 | Modify summarized note using free prompting | Gemini and note update APIs | Generate proposed revision, show diff/preview and require approval before saving |
| 10 | Copy clinical notes | Read/create/update note APIs | Server-side copy adapter with source/target validation and attribution |
| 11 | Copy attestation | Existing note/attestation-related capabilities | Server-side copy workflow and provider/encounter validation |
| 12 | Extract labs, medications and imaging from summaries | Existing extraction and catalog-matching work | Structured extraction schema, catalog matching, confidence and review workflow |
| 13 | Share files | Upload/file-share APIs | Verify file ownership, recipient, practice access and confirmation |
| 14 | Delete or duplicate encounters | Existing encounter APIs | Explicit confirmation, eligibility checks, idempotency and audit |
| 15 | Assign/reassign physician | Existing provider/assignment APIs | Validate provider/practice compatibility and record the assignment change |
| 16 | Add/remove encounters from sidebar | Existing encounter list/sidelist APIs | Authorized state update and UI refresh |
| 17 | Retrieve latest progress note | Direct SQL and note APIs | Deterministic latest-note rules and source reference |
| 18 | Retrieve patient history and previous encounters | Patient/encounter SQL and APIs | Date-ordered retrieval, filters and context limits |
| 19 | Search historical notes by keywords | Clinical BM25 | Complete coverage, authorization and record-level source references |
| 20 | Generate notes using multiple patient records | Context builder and retrieval services | Explicitly selected records, source separation and conflict handling |
| 21 | Follow-up questions about retrieved information | Session and working memory | Resolve pronouns/references safely and revalidate current patient scope every turn |
| 22 | Analyze uploaded medical images/documents | OCR/Gemini Vision services | Secure upload, ownership checks, extraction validation and document references |
| 23 | Create medication/lab orders | Existing domain APIs must be verified individually | Confirm catalog and order APIs; require clinician review/approval before submission |
| 24 | Resolve missing/conflicting patient data | Patient context and classification | Detect ambiguity, ask a focused clarification and never invent missing data |
| 25 | Prevent unauthorized or duplicate actions | Main backend auth, validation and audit infrastructure | Server-side authorization, idempotency keys, duplicate checks and action audit records |
| 26 | Save coding entries as drafts | Existing coding save-draft capability | Add scoped, audited draft tool and validate side effects |
| 27 | Edit/update coding entries | Existing coding APIs where supported | Add validated update workflow and audit history |
| 28 | Delete eligible draft coding entries | Existing coding APIs where supported | Restrict to eligible drafts; finalized coding must not be silently deleted |
| 29 | Review/finalize coding and correct finalized codes | Existing coding workflow requires validation | Approval, audit trail and amendment/reversal rather than silent deletion of finalized codes |

### 9.2 High-risk action policy

The following actions must not be automatically executed merely because Gemini requests them:

- Sign or unsign a note.
- Finalize clinical documentation.
- Delete an encounter.
- Create or submit medication, laboratory or imaging orders.
- Send an encounter for billing.
- Finalize coding or alter finalized coding.
- Share a confidential file with another user.

Each action requires server-side authorization, business-rule validation, an explicit confirmation step where appropriate, idempotency protection and an audit record.

**Implementation warning:** An audited API review identified a provider `save-draft` path that could implicitly sign and mark a note as seen. Inspect and isolate such side effects before exposing the API as a chatbot tool. Do not assume endpoint names accurately describe every side effect.

---

## 10. Redis, Background Processing and Incremental Data Updates

### 10.1 Redis responsibilities

Use Redis for short-lived or rebuildable data such as:

- Active conversation/session state.
- Recent conversation context and working-memory cache.
- Patient-context cache with strict user/practice/patient scoping.
- Retrieval-result cache with an index/version key.
- Rate limits and short-lived tool execution coordination where appropriate.

PostgreSQL remains the durable source for chat history, clinical records and audit data. Do not make Redis the only copy of important conversation or clinical data.

### 10.2 Incremental indexing lifecycle

A new or updated clinical note must not require a manual full re-index. The target flow is:

```text
Note created / updated / deleted / finalized
                  |
                  v
       Emit indexing event / outbox row
                  |
                  v
        Background index worker
                  |
                  v
       Extract and normalize passages
                  |
                  v
       Update BM25 passage index
                  |
                  v
       Generate/update embeddings
                  |
                  v
       Invalidate affected retrieval cache
                  |
                  v
       Record status, retry or dead-letter
```

Use the existing BM25 outbox/worker foundation where possible. Add a reconciliation job to detect missed events, stale hashes and missing index entries.

---

## 11. Response Grounding and Clinical Evaluation

A production clinical chatbot must be able to explain which records support a patient-specific statement.

### 11.1 Response evidence requirements

For patient-specific answers, retain structured source metadata such as:

- Patient ID and authorized practice scope (internal metadata; do not expose unnecessary identifiers in the UI).
- Source table/type and record ID.
- Encounter ID and date of service where relevant.
- Note/session/final-note reference.
- Section or passage reference.
- Record status (draft, signed, final, deleted, etc.).
- Retrieval method and ranking metadata.
- Source timestamp or version/hash where available.

The model must distinguish:

- Information explicitly documented in the chart.
- Information not found in the retrieved records.
- Information that is unavailable because a record or source is missing.
- Conflicting information from different records.
- General educational information that is not patient-specific advice.

Do not turn “not found in the retrieved records” into “the patient does not have this condition.”

### 11.2 Evaluation areas

| Area | What to test |
|---|---|
| Intent classification | Correct route for generic, clinical, document-search and action questions |
| Patient resolution | Exact match, multiple matches, no match and ambiguous patient reference |
| Authorization | Cross-user, cross-practice and cross-patient access attempts must fail |
| SQL retrieval | Correct latest note, encounter, medications, vitals, diagnoses and dates |
| BM25 | Precision, recall, MRR, coverage and query-type breakdown |
| Vector retrieval | Semantic relevance, patient-scope isolation and incremental update behavior |
| Hybrid RAG | Fusion/reranking relevance and latency compared with each retrieval method alone |
| Grounding | Claims supported by retrieved source records and accurate citations |
| Clinical extraction | Correct structured values, units, negation, status and catalog matching |
| Actions | Confirmation, authorization, idempotency, audit record and safe failure behavior |
| Robustness | Empty data, malformed content, timeout, Redis outage, Gemini error and retry behavior |
| Regression | Known clinical scenarios and previously observed hallucination cases |

BM25 metrics already collected are useful baseline data, but they are not a complete chatbot quality or clinical safety evaluation.

---

## 12. Recommended Implementation Order

The 16 phases remain the master scope. The following execution order prioritizes dependencies and production risk.

| Execution stage | Phases | Main objective | Exit condition |
|---|---|---|---|
| 1. Secure core | 0–3 | Authentication, authorization, intent routing, patient context and direct SQL retrieval | Cross-practice/patient tests pass; source retrieval is correct and auditable |
| 2. Tool execution foundation | 4–5 | Gemini function calling and MCP tool integration | Tools are typed, authenticated, scoped, validated and tested; write approvals work |
| 3. Reliable retrieval | 6–10 | Document processing, BM25, embeddings, hybrid RAG and orchestration | Complete indexing coverage, automatic refresh, scoped retrieval and relevance benchmarks pass |
| 4. Clinical intelligence and actions | 11–12 | Note generation/editing, coding, structured extraction and clinical workflow actions | Clinician review/confirmation, backend validation and audit trails pass scenario tests |
| 5. Optimization and release | 13–15 | Redis, background work, grounding, evaluation, monitoring and deployment | Security, clinical safety, performance, reliability and operational acceptance gates pass |

### Recommended immediate work

1. **Close Phase 0 security gaps first.** Verify authentication and practice/patient authorization in the V2 chat API, direct SQL services, BM25 routes and every tool execution path.
2. **Finish V2 direct retrieval.** For each supported clinical question, prove that the orchestrator invokes the correct SQL service and returns source-linked records.
3. **Fix BM25 indexing coverage and automation.** Complete paginated backfill, note lifecycle enqueue, worker operation, reconciliation, transactional updates and route authorization.
4. **Finish Gemini function-calling execution.** Validate schemas, tool selection, backend invocation, errors, confirmation and audit behavior.
5. **Implement MCP as a separate integration layer.** Reuse existing backend services instead of duplicating business logic.
6. **Complete vector search only after the target PostgreSQL environment is verified.** Implement incremental embedding updates, then hybrid retrieval and reranking.
7. **Add clinical workflow actions gradually.** Start with low-risk read operations; introduce writes only with authorization, review and confirmation controls.
8. **Create a repeatable evaluation suite.** Include real retrieval test cases, empty/conflicting chart data and known hallucination examples.

---

## 13. Architecture and Engineering Decisions to Record

Before declaring the V2 design stable, document and agree on these decisions:

1. **Canonical chatbot persistence:** V2 `chat_conversations` / `chat_messages` / `chat_working_memory` versus legacy `chatbot_sessions` / `chatbot_messages`.
2. **Identity source:** Verified JWT claims only; do not trust `userId`, `patientId` or `practiceId` supplied by a client without authorization checks.
3. **Clinical data access boundary:** Existing authenticated main-backend APIs or approved internal service adapters; avoid direct unauthenticated calls to auxiliary services.
4. **Tool architecture:** Which tools are native Gemini functions, which are exposed through MCP, and which backend service owns each business operation.
5. **Patient-context policy:** How patient switching, multi-patient questions, follow-up references and cache invalidation work.
6. **Retrieval policy:** When to use direct SQL, BM25, vector search, hybrid RAG or more than one method.
7. **Index lifecycle:** How note create/update/delete/finalize events trigger BM25 re-indexing and embedding refresh.
8. **Clinical approval policy:** Which operations are read-only, draft-only, confirmation-required or prohibited for automatic execution.
9. **Audit policy:** Which user, patient, practice, tool, source records, parameters, approval and outcome are logged.
10. **Release gates:** The tests and evidence required to mark each phase complete.

---

## 14. Definition of Done for Production

The chatbot must not be called production-ready until all applicable checks below pass.

### Security and authorization

- [ ] Chat requests authenticate the user through verified JWT or the approved identity mechanism.
- [ ] The server derives the user identity from verified claims, not request-supplied identity fields.
- [ ] Every clinical read/write is scoped to authorized tenant, practice and patient records.
- [ ] Cross-practice and cross-patient access tests fail safely.
- [ ] MCP tools, Gemini functions, OCR and notes-builder integrations use a trusted service boundary.
- [ ] Secrets and sensitive patient data are not leaked into application logs or model diagnostics.

### Retrieval and memory

- [ ] V2 conversation persistence has one documented canonical schema.
- [ ] Redis expiry/recovery and cache invalidation are tested.
- [ ] Direct SQL retrieval returns correct records and source references.
- [ ] BM25 backfill reaches the intended eligible corpus.
- [ ] Note lifecycle changes automatically refresh the relevant BM25 passages.
- [ ] Vector embeddings and search are tested if Phase 8 is included in the release.
- [ ] Patient/practice filters are applied consistently to SQL, BM25, vector and cached results.

### AI and clinical workflows

- [ ] Intent routing and tool selection pass a versioned evaluation suite.
- [ ] Tool arguments are validated independently of Gemini output.
- [ ] High-risk actions require the intended clinician confirmation.
- [ ] Writes are idempotent or have duplicate-action protection.
- [ ] Note status, signed/finalized lifecycle and coding restrictions are respected.
- [ ] Patient-specific claims have traceable record-level evidence.
- [ ] Missing and conflicting information is communicated accurately.

### Operations and reliability

- [ ] Errors, timeouts, retries and model/provider outages are handled safely.
- [ ] Background workers have monitoring, retry and dead-letter handling.
- [ ] Audit logs are queryable and verified.
- [ ] Latency, token usage, retrieval quality and failure rate are measured.
- [ ] Load, security and regression testing pass.
- [ ] Deployment, rollback and incident procedures are documented.

---

## 15. Final Engineering Recommendation

Continue with **AI Engine V2 as the primary chatbot architecture**. Reuse the legacy patient resolution, session recovery and clinical prompt patterns where they remain useful, but do not preserve duplicate or insecure implementations simply for compatibility.

Use the following principles throughout development:

- PostgreSQL is the durable source of truth; Redis is a cache/session layer.
- Direct SQL handles structured clinical facts; BM25 and vector search handle relevant historical text/document retrieval.
- Gemini classifies, reasons over supplied evidence and requests tools; trusted backend code authorizes and executes operations.
- MCP is a reusable tool interface, not a substitute for backend authentication or business rules.
- Existing TIA-MD APIs should own clinical writes and lifecycle rules.
- Clinical actions require explicit approval where appropriate and must be auditable.
- No phase is complete merely because a service, route, table or demo response exists; it is complete only when its end-to-end behavior, authorization and acceptance tests pass.

**Bottom line:** The project has a meaningful working foundation—legacy patient-aware chat, V2 orchestration/context work, Gemini integration and custom clinical BM25. The next milestone is to make the V2 path secure and verifiably retrieve the right clinical records, then finish function/MCP tools and incremental retrieval before expanding clinical write actions. Production readiness is a gated outcome, not a label to apply to the demo.

---

## 16. Evidence Basis and Verification Notes

This review consolidates the following project material and previously shared implementation details:

- `Tia_MD_Master_Development_Roadmap new.docx` – 16 phases, chatbot scenarios and execution stages.
- `Tia_MD_Master_Development_Roadmap.docx` – earlier master roadmap version.
- `Pasted markdown(5).md` – TIA-MD microservice/API discovery, chatbot scenario mapping, endpoint reuse analysis and security notes.
- `Pasted markdown(1).md` – legacy chatbot microservice flow, file layout, APIs, session architecture, patient resolution and intent routing.
- `Pasted markdown(4).md` – clinical BM25 architecture audit, indexing workflow, known gaps and remediation plan.
- Previous AI Engine V2 discussions – V2 conversation tables, patient context services, orchestrator, working memory, Gemini engine configuration and early function-calling integration.
- Previous BM25 evaluation discussions – historical precision, recall, MRR and latency results.

Where these materials describe different implementation generations or different environments, this document keeps them separate rather than assuming they are all active in the current deployment. Re-run repository and environment checks before using this document as a release sign-off.
