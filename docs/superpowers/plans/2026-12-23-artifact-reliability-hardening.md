# Xiaoman Artifact Reliability Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make asynchronous artifact generation, persistence, delivery, and packaging safe under retries and concurrent Cloudflare Workers, with verifiable format-level recovery and a reproducible plugin build.

**Architecture:** Treat the persisted async job as the idempotency authority. Derive a stable identity from the host tool invocation (`runId`, `stepId`, `toolCallId`), persist a canonical payload digest, and use conditional state transitions to prevent duplicate generation. Use a dedicated opt-in remote D1 smoke workflow for true Cloudflare D1 contention; keep local SQLite tests explicitly labeled as local behavior tests. Use a D1 unique-key write-intent ledger to guard immutable versioned R2 keys, then test failure/recovery at each format boundary. Preserve the existing source-derived manifest check and `npm run sync` build path rather than creating a second source of truth.

**Tech Stack:** TypeScript, Vitest, QFlareBot PluginDB, Cloudflare D1 REST API for opt-in remote contention tests, Cloudflare R2 binding, GitHub Actions, `qqbot-plugin build`.

**Spec:** User request in the conversation (six ordered stages: Generation Ledger, real D1 concurrency, R2 write protection, four-format fault injection, Manifest validation, final plugin build).

## Global Constraints

- Keep async artifact generation rollout-gated; do not silently enable it for existing deployments.
- Keep tenant isolation on `user_id` and `user_conversation`; never return another user's job/artifact.
- Generation retry must not create a second artifact for the same tool invocation.
- Delivery remains independently retryable; never regenerate an already committed artifact merely because QQ delivery failed.
- Use immutable versioned R2 keys; never overwrite a committed version with different bytes.
- Never run remote D1 tests against production by default; require explicit dedicated test database credentials and clean up test tables.
- Do not claim real D1 verification from SQLite or mocked PluginDB tests.
- Do not merge, release, or deploy production as part of this hardening branch.

## Review Focus

- Same invocation retried with an identical payload returns the original job and terminal state.
- Same invocation identity with a different payload is rejected as an idempotency conflict.
- Concurrent claims against a real D1 database produce exactly one winner.
- A repeated R2 write with identical bytes is safe; different bytes at the same immutable key are rejected.
- Failure after provider generation but before D1 commit is recovered without a second artifact.
- QQ delivery failure/retry does not alter generation status or invoke a Provider again.

---

### Task 1: Generation Ledger

**Files:**
- Modify: `src/artifacts/jobs/state.ts`
- Modify: `src/artifacts/jobs/store.ts`
- Modify: `src/artifacts/jobs/queue.ts`
- Modify: `src/artifacts/tools.ts`
- Modify: `src/artifacts/jobs/store.test.ts`
- Modify: `src/artifacts/jobs/worker.test.ts`
- Modify: `src/artifacts/migrations.ts` (only if a shared migration is required)

**Interfaces:**
- Add a deterministic invocation identity derived from `runId + stepId + toolCallId`; hash it before storing so raw platform identifiers are not persisted as the primary key.
- `enqueueArtifactJob(db, payload, { idempotencyKey, maxAttempts? })` returns the existing or newly created job identity and persisted status.
- Persist a payload digest. Reuse with the same digest returns the existing job; reuse with a different digest or different owner/conversation fails closed.
- Insert with conflict-safe SQL and read-after-write verification; do not swallow unrelated D1 errors.

- [ ] Write tests for duplicate enqueue, changed-payload conflict, owner/conversation mismatch, and replay of a completed job.
- [ ] Run the targeted Vitest tests and confirm each new test fails for the expected reason.
- [ ] Implement stable ID derivation and conflict-safe enqueue.
- [ ] Verify retrying the same invocation returns the same job ID and does not insert another row.
- [ ] Run typecheck and all artifact job tests.

### Task 2: Real Cloudflare D1 Concurrency Acceptance

**Files:**
- Create: `scripts/d1-artifact-concurrency-smoke.mjs`
- Create: `.github/workflows/d1-artifact-concurrency.yml`
- Modify: `package.json` only to add a dedicated script if needed.
- Modify: `docs/superpowers/plans/2026-12-23-artifact-reliability-hardening.md` with run instructions and evidence.

**Interfaces:**
- Use a dedicated D1 test database configured through GitHub Actions secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `D1_TEST_DATABASE_ID`; the script verifies that its database name contains `test` and does not contain `prod` before writing.
- Use the documented Cloudflare D1 REST query endpoint and parameterized SQL.
- Create a uniquely named temporary probe table; run concurrent invocations of the production claim SQL shape; assert exactly one successful claim; drop the table in `finally`.
- The workflow is manual/opt-in and must fail loudly when credentials are absent. Never point it at the production D1 database.
- This remote smoke test verifies D1's real atomic claim semantics; it does not replace Worker binding integration tests.

- [ ] Add a smoke-test assertion contract and local fixture validation.
- [ ] Verify missing credentials fail before any API call.
- [ ] Verify cleanup executes after both success and failure.
- [ ] Run only when a dedicated non-production D1 test database is configured; record run URL and result.

### Task 3: R2 Immutable Write Protection

**Files:**
- Modify: `src/artifacts/storage.ts`
- Modify: `src/artifacts/security.ts` only if key validation needs strengthening.
- Modify: `src/artifacts/artifact-core.test.ts` or create a focused storage test file.

**Interfaces:**
- The QFlareBot `ScopedR2.put` contract currently exposes only `contentType` and `metadata`, not R2 `onlyIf`; do not claim atomic R2 conditional writes are available through this wrapper.
- Use a D1 unique-key write-intent ledger to serialize this plugin's Workers. Bind each key to SHA-256, byte size, and content type; identical retries are idempotent and conflicting bytes fail closed.
- Read back any existing R2 object and verify bytes before accepting it. Recover reserved objects after interrupted D1 commits; release reservations only after deletion is confirmed.
- This protects writers that use the plugin's D1 ledger. External writers that bypass it remain outside this guarantee.

- [ ] Add tests for first write, identical retry, conflicting bytes, and read-after-write checksum validation.
- [ ] Confirm the tests fail against unconditional overwrite behavior.
- [ ] Implement D1-ledger-backed immutable writes using the actual `ScopedR2` contract.
- [ ] Run storage and ArtifactService tests.

### Task 4: Four-Format Fault Injection and Recovery

**Files:**
- Modify: `src/artifacts/jobs/worker.test.ts`
- Modify: `src/artifacts/artifact-core.test.ts`
- Modify: `tests/integration/xiaoman-artifact-acceptance.test.ts` only where a true integration boundary is covered.

**Interfaces:**
- Exercise DOCX, PDF, PPTX, and XLSX independently through the real Provider + ArtifactService + storage path.
- Inject faults at provider generation, validation, R2 put, D1 commit, and QQ delivery.
- Assert generation ledger state, artifact/version row count, R2 object count, checksum integrity, and recovery behavior.
- Delivery failure must be retried from the persisted artifact; Provider invocation count remains one.
- Avoid asserting only mock calls when persisted state or bytes can be inspected.

- [ ] Add one failing test per format for recoverable storage/commit failure.
- [ ] Add a cross-format delivery-failure test proving no regeneration.
- [ ] Implement only the missing recovery behavior exposed by those tests.
- [ ] Run focused tests, full `npm test`, and integration suite.

### Task 5: Manifest Source/Artifact Parity

**Files:**
- Review: `src/manifest.test.ts`
- Review: `.github/workflows/ci.yml`
- Modify only if the existing check has a demonstrated coverage gap.

**Interfaces:**
- Keep `extractPluginManifest()` as the source of truth.
- Verify all generated/compared fields, including `commands`, `defaultConfig`, routes, cron, events, permissions, services, and Durable Objects.
- CI must run `npm run sync` (which runs `qqbot-plugin build` and copies `dist/manifest.json`) and fail if the committed root manifest differs.
- Do not hand-edit generated manifest fields to silence a mismatch.

- [ ] Add a behavior-level regression test for any uncovered manifest field.
- [ ] Run manifest test and inspect the actual generated diff.
- [ ] Update committed manifest only from the actual CLI-generated output.

### Task 6: Final Build and Branch Acceptance

**Files:**
- Review: `package.json`
- Review: `.github/workflows/ci.yml`
- No release/deployment files unless a demonstrated build issue requires a fix.

**Interfaces:**
- Required checks: `npm run typecheck`, `npm test`, `npm run typecheck:integration`, `npm run test:integration`, and `npm run sync`.
- Verify generated `dist/manifest.json` and root `manifest.json` are byte/field consistent.
- Inspect CI logs and artifact output; report which checks ran locally, in CI, and against real Cloudflare D1 separately.
- Open a draft PR only after the branch checks pass. Do not merge or deploy.

- [ ] Run all checks through GitHub Actions.
- [ ] Confirm every job is green and inspect failure logs if not.
- [ ] Review the complete diff for secrets, tenant isolation, SQL parameter arity, retry semantics, and generated manifest drift.
- [ ] Open a draft PR with explicit verification evidence and outstanding limitations.


## Execution Rulings

- Ruling: Use the D1 immutable-write ledger rather than R2 binding `onlyIf` — the actual QFlareBot `ScopedR2` interface does not expose conditional headers/options — cost if wrong: external writers that bypass this plugin's D1 ledger are not serialized; read-back SHA-256 checks still detect conflicting bytes before the plugin reports success.
- Ruling: Bind async artifact IDs to stable job IDs and recover reserved bytes after interrupted D1 commits — otherwise a crash after artifact commit but before queue completion can create a second artifact on retry — cost if wrong: stable IDs can collide if invocation scope is incomplete, so invocation hashes include actor and conversation scope and the payload digest is checked.
- Ruling: Do not use the existing `qqbot` or `xiaoman-delivery-db` databases for the remote concurrency test — Cloudflare account inspection showed both are production databases, not isolated test databases — cost if wrong: the D1 test remains unexecuted until a dedicated test database is provisioned.


## Verification Evidence

- Dedicated Cloudflare D1 database provisioned: `xiaoman-artifact-test` (isolated from the two existing production databases).
- Real D1 run via the authenticated Cloudflare connection: 12 concurrent idempotent inserts produced exactly 1 winner; replay with a different digest produced 0 changes and preserved the original digest; 16 concurrent production-shape claim updates produced exactly 1 winner; persisted state was `status=running`, `stage=generating`, `attempt=1`. Temporary probe table was dropped.
- The GitHub Actions workflow is retained for repeatable future runs. To enable it, add repository secrets `CLOUDFLARE_API_TOKEN` (D1 Read + Write), `CLOUDFLARE_ACCOUNT_ID`, and `D1_TEST_DATABASE_ID` (the dedicated test database UUID). The workflow and script refuse a database whose name does not contain `test` or contains `prod`.
