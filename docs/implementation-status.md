# Implementation status

Updated: 2026-12-17. Release: local MVP 0.1.0.

## Delivered

- Loadable Manifest V3 extension with React side panel and in-page element highlights.
- Shared chat/task runtime with demo and configurable Chat Completions compatible providers.
- Validated browser tools for observation, highlighting, scrolling, navigation, clicking, filling, selecting, and file attachment.
- Local execution checks for task, tab, browser session, document, snapshot, control version, command expiry, and concrete authorization.
- Separate authorization of file transfer and submission; grants bind to current observed fields and known destinations and are consumed once.
- Local command journal, duplicate suppression, task pause/cancel/takeover/resume, and manual-input interruption.
- Full-document link navigation reconciliation without repeating the originating click.
- SQLite persistence with atomic task/event writes, event replay endpoints, startup recovery, and explicit unknown outcomes.
- Loopback-only authenticated API/WebSocket transport, origin checks, and Host-header checks.
- User-selected local files, hash verification before website transfer, and a real byte-upload fixture.
- Browser speech recognition and synthesis adapter, shared final voice transcripts, and voice task-control commands.
- Local demonstration website, source code, pinned dependencies, lockfile, build script, and setup instructions.

## Verification results

| Check | Result |
| --- | --- |
| TypeScript validation | Passed |
| Extension build | Passed |
| Unit/integration and worker tests | 89 passed on 2026-12-18 with PostgreSQL (56 pass, 33 skipped without it) |
| Playwright extension workflows | 11 passed on 2026-12-18 in-process on SQLite, and with the API plus two worker processes on PostgreSQL |
| Dependency audit at installation | No known vulnerabilities reported |

The browser tests ran against the built extension in an isolated Playwright Chromium profile and the actual local backend. They cover:

1. Chat-driven form completion, authorized byte upload, single submission, and receipt verification.
2. Takeover, fresh observation on resume, and declined submission.
3. Guide-mode website answers with unchanged fields.
4. A second task in the same document with a fresh control epoch.
5. Panel closure pausing a pending task.
6. Injected final voice transcripts starting a task and revoking a pending action through takeover.
7. A reviewed link click followed by full document navigation and continued form preparation.
8. Changed form values invalidating a pending approval without submitting.
9. Oversized documents rejected before registration or transfer.
10. Password, one-time-code, and card-number field values excluded from observations.
11. Transport disconnect clearing local approval state, followed by reconnect without automatic execution.

The 2026-12-16 testing pass reproduced and fixed five defects: delayed voice results after microphone shutdown, stale speech-completion callbacks reopening recognition, obsolete recognition errors affecting a new session, expired approvals that could not be declined, and stale review cards after transport disconnect. That run passed 15 unit/integration tests and 11 browser workflows.

The 2026-12-17 pass reproduced and fixed delayed task creation after Stop, a delayed Resume overriding a newer Stop, offline cancellations being lost after reconnect, and invalid resume/correction requests aborting otherwise valid model work. The current 20 unit/integration and worker tests pass, along with TypeScript validation and the extension build. Worker tests execute the bundled background code against controlled Chrome and transport substitutes plus the actual backend runtime; they do not replace browser validation. Browser workflows were rerun after milestone M1 and all 11 pass. See [the test report](test-report.md).

The provider integration test uses a local HTTP fixture and validates outgoing context and incoming tool schemas. It does not demonstrate live external model quality.

The voice test injects speech-recognition events. It verifies routing and control behavior, not real microphone capture, speech-service availability, speech accuracy, or acoustic interruption.

## Target-architecture progress

Screen vision added 2026-12-18 (the screenshot portion of M6/B09): an opt-in panel control captures the active bound website before planning and after actions. `apps/extension/vision.ts` serializes and bounds JPEG captures, verifies the tab and DOM observation, and discards images after Stop or tab changes. Snapshots carry an optional validated image and elements carry CSS bounding boxes. `CompatibleModel` sends the image through Chat Completions multimodal content; text-only mode remains supported. A latest-image preview, capture/privacy disclosure, and setup instructions are in the panel and README. Actions still use DOM refs and existing approvals. Coordinate execution, frames, shadow DOM and CDP remain pending. The deterministic demo does not interpret images; no live model credentials were supplied.

Work follows the milestones and tickets in [the build handoff](handoff.md).

| Milestone | Tickets | Status |
| --- | --- | --- |
| M1 Contracts and store interface | B01, B02 | Done 2026-12-17 |
| M2 PostgreSQL store | B03 | Done 2026-12-18 |
| M3 API/worker split | B04, B05 | Done 2026-12-18 |
| M4 Identity and tenancy | B06 | Next |
| M5, M7 to M10 | B07, B08, B10 to B12 | Not started |
| M6 Website coverage | B09 | Screenshot vision implemented; other adapters pending |

M1 delivered:

- `SchemaVersion = 2` in `packages/contracts.ts`, with optional `frameId`, `viewport`, `capabilities` and `screenshotRef` on snapshots, `frameId` and `boundingBox` on elements, and `schemaVersion`, `frameId` and `leaseId` on commands. Version 1 data still validates. New tools (`pressKey`, `manageTab`, `askUser`) are deferred to B09 because they need executors.
- The extension reports `frameId: 0`, viewport and `['dom']` capabilities, and refuses commands for any other frame or a newer protocol version instead of running them in the top document.
- An asynchronous `TaskStore` interface (`packages/store/types.ts`, moved from `apps/api/store/` in B04) with the SQLite adapter (`store/sqlite.ts`), shared restart recovery (`store/recovery.ts`), and `createStore` selecting by `DATABASE_URL` (`store/index.ts`). Setting `DATABASE_URL` fails clearly until B03.
- Versioned SQLite migrations in `PRAGMA user_version`. Existing databases upgrade in place; rows and databases from a newer schema are refused. Tasks gained an indexed `status` column for device-scoped open-task queries.
- The runtime serializes writes per task, since store calls can now interleave. In-process locking is enough for one backend process; B04 must enforce the same with leases and version checks in the database.

M2 delivered:

- `PostgresTaskStore` (`packages/store/postgres.ts`), selected by `DATABASE_URL`, with tasks, messages, a command journal and events in separate tables. Documents and free text use `json` so content round-trips exactly (key order, NUL characters).
- Migration runner with an advisory lock, a newer-schema guard and rollback (`postgres-migrations.ts`, `db/migrations/postgres/0001_init.{up,down}.sql`), plus `db:migrate`, `db:rollback` and `db:status` scripts.
- The store contract suite runs against SQLite and PostgreSQL; a parity test drives the same runtime script through both and requires identical tasks, events and client messages.
- Approval fingerprints hash key-sorted JSON, so they no longer depend on object key order (which `jsonb` and other stores do not preserve).
- Not included: copying existing SQLite data into PostgreSQL; owner/tenant columns (B06); the outbox (B05).

B04 delivered (API/worker split, R2):

- The runtime and store moved to `packages/runtime` and `packages/store`, shared by `apps/api` and the new `apps/worker`. `AGENT_RUNTIME=queued` (PostgreSQL only) makes the API queue steps instead of running them; `in-process` stays the default and is unchanged.
- Optimistic concurrency on both stores: every task has a `revision`, and a commit based on a stale read fails with `StoreConflictError` and changes nothing. API handlers retry on fresh state; a worker drops its decision and re-queues the step. This is what makes a takeover win across processes.
- `task_jobs` (migration `0002_jobs`): one job per task, written in the same transaction as the change that needs a step. Workers claim with `FOR UPDATE SKIP LOCKED`, hold a renewable lease timed by the database clock, and a job whose lease expired is claimable again (crash recovery).
- Fencing: a worker's commits carry its lease token and are rejected with `LeaseLostError` once the lease is gone, so a stalled worker cannot dispatch after another took over.
- Cross-process notifications via PostgreSQL `NOTIFY`, sent only on commit and scoped by schema. The API relays workers' changes and delivers their journaled commands; workers cancel an in-flight model call when the API pauses, cancels or redirects the task. After a listener reconnect the API resends the state of open tasks.
- Limits: run a single API process (it owns the browser sockets). A job that keeps crashing its worker is retried without limit; there is no dead-letter state yet. API restart still pauses open tasks, as before, because every browser connection drops.

B05 delivered (outbox, replay, idempotency, R2):

- Device event stream with a client cursor: `TaskStore.stream(deviceId, after)` and `streamHead()`. On SQLite the cursor is the event id (one writer commits in id order). On PostgreSQL every event gets an `outbox` row in its own transaction (migration `0003_outbox`), and `publish()` numbers committed rows in order under the `stream_head` row lock. Event ids cannot be the cursor there: a transaction holding a lower id can commit after one holding a higher id.
- `apps/api/stream.ts`: the API runs the publisher (woken by commit notifications, with a 500 ms poll as fallback) and a per-device pump that replays from the cursor reported at sign-in and then sends new events. A missing cursor, or one ahead of the stream, starts at the head. The extension keeps `eventCursor` and ignores anything at or below it.
- Idempotency keys on create, control, authorize and message (`IdempotencyKeySchema`, payload `idempotencyKey` or HTTP `Idempotency-Key`). The key is recorded in the same transaction as the request's first change, together with a hash of the request; a repeat returns the current task, and the same key with a different request is refused. Concurrent duplicates resolve through the unique key and the existing conflict retry. Keys are pruned after 24 hours.
- The wire protocol only gained optional fields and messages: `cursor` in `auth` and `ready`, and a new `event` message. Older extensions ignore them.
- Limits: published outbox rows are kept as the replay log until retention (B12) prunes them. A repeated request returns the task's current state, not a copy of the original response.

## Differences from the target architecture

| Planned area | Current implementation | Remaining work |
| --- | --- | --- |
| Storage and workers | SQLite, one backend process, in-process scheduling | PostgreSQL, durable job/outbox queue, worker leases, separate processes |
| Identity | One local operator token plus device partitioning | User accounts, per-device credentials, revocation, multi-user isolation |
| Voice | Browser-native half-duplex recognition/synthesis in the visible panel | Provider streaming, offscreen media, reliable full-duplex interruption, voice approvals |
| Website coverage | Top-document DOM tools, standard forms, local fixture | Frames, shadow DOM, screenshots/vision, debugger adapter, custom widgets, real-site evaluation |
| Autonomy | Automatic preparation, reviewed uploads and clicks | Explicit standing-effect scopes and policy evaluation for broader delegation |
| File discovery | User-selected bytes held in worker memory, 5 MB per file | Native companion, permission-scoped folders, resumable file references |
| Recovery | Pauses and reconciles; restart never silently resumes | Managed unattended recovery and larger workflow evaluations |
| Observability | Durable task/events and structured outcomes | Operational dashboards, tracing, metrics, retention/deletion APIs |
| Deployment | Loopback development server and unpacked extension | Production hosting, TLS, secret management, store packaging/review |

## Practical limitations

This is a runnable development implementation, not the completed production architecture. It supports controlled workflows and provides extension points for general model reasoning; it does not guarantee arbitrary website automation.

Speech and external model credentials were not available for live validation. Full hands-free review of uploads/submissions is not included: those effects require visible confirmation buttons. Voice recognition pauses while synthesized speech plays; local Stop controls remain available.

SQLite task data is not application-encrypted. Sensitive-input exclusion is heuristic. Generic website JavaScript can initiate effects in response to typing or clicks, and the extension does not intercept every network request. The user must restrict testing to appropriate websites and data.

Browser restart invalidates task bindings even if numeric tab IDs are recycled. Cancel old tasks and bind again. File bytes are intentionally volatile and may be lost when the extension worker restarts.

## Recommended next implementation milestone

Validate a chosen live model and streaming voice provider, then add the offscreen audio session and reliable interruption path. In parallel with that product work, introduce PostgreSQL and durable worker/outbox semantics before any hosted or multi-user deployment. Expand browser evaluation to a permissioned set of real websites before advertising general coverage.
