# Browser Agent test report

Updated: 2026-12-18. Scope: local MVP and its built Chrome extension.

## Screen vision verification (2026-12-18)

### Live Anthropic activation verification

The final activation run passed formatting, TypeScript, 66 unit/integration tests, the extension build, and all 12 standard Chromium workflows. The 33 PostgreSQL tests remain skipped without a configured test database. Existing asynchronous database-close log errors remain in the unit-test teardown; no test failed.

The new opt-in `npm run test:live` workflow passed against the already running production backend on port 4317 with `claude-sonnet-5-5`. It uses an isolated Chromium profile and a disposable extension build:

- A canvas-only chart was correctly described as Beta/orange, then Gamma/green after its pixels changed. The labels and colors were absent from the DOM observation.
- The screenshot preview decoded successfully, stayed within size bounds, and changed with the chart.
- Stop and switching to another tab paused running tasks; the test cancelled both paused tasks afterward.
- Assist mode filled three exact synthetic form values, including punctuation, and completed with zero submission requests.

The adapter now sends Anthropic strict `json_schema`, since prompt-only JSON produced extra trailing text in an integrated test. Its schema derives from the existing decision contract, and local validation retains length limits and rejects unsupported tools. Other providers retain `json_object`. Optional Anthropic workspace headers are confined to the exact Anthropic hostname.

Run the live test with `AGENT_LIVE_PROJECT` pointing to the configured runtime project. It uses real paid model calls and saves synthetic chart/panel evidence under `work/live-vision-results`; it never prints provider credentials or the backend token. Broad capture access is confined to the disposable headless test extension. The shipped manifest is unchanged. Normal Chrome installation and toolbar-based permission acquisition still require a manual check; Browser Agent was absent from the inspected normal-profile toolbar menu.

### Original implementation verification

`npm run format:check` and `npm run check` pass: typechecking, 61 passing tests, 33 PostgreSQL tests skipped without `TEST_DATABASE_URL`, and an extension build. `npm run test:e2e` passes all 12 Chromium workflows, including a real visible-tab screenshot before planning and after form-filling actions, JPEG decoding and preview rendering. The new screenshot workflow grants `<all_urls>` only in a disposable headless test build because the test runner cannot click the toolbar to grant `activeTab`; the shipped manifest retains its existing permissions. Manual toolbar permission acquisition is documented but not automated.

Worker-harness tests verify opt-in capture, resizing, disabling capture, rejecting a background tab, discarding pixels after Stop or tab changes, and screenshot schema bounds. The provider fixture verifies actual multimodal request structure, a single image part, and the original text-only request shape. The original implementation run did not use external-model credentials; the live activation run above supersedes that limitation. The remaining historical sections record earlier validation runs.

## Result

After milestone M3 (tickets B04 and B05), 89 unit/integration and worker tests pass with a PostgreSQL test database, including the store contract on all stores, parity between SQLite, PostgreSQL and the queued API/worker runtime, lease, fencing and crash tests, and event-stream and idempotency tests; without one, 56 pass and the 33 PostgreSQL tests are skipped. TypeScript validation and the extension build pass. All 11 browser workflows pass in-process on SQLite, and with the API and two separate worker processes on PostgreSQL. The browser suite was last run inside the Codex sandbox after M1.

| Check                                   | Outcome                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript: `npm run typecheck`         | Passed                                                                                                                                                                               |
| Unit/integration and worker: `npm test` | 89 passed with `TEST_DATABASE_URL` on 2026-12-18 (after B05); 56 passed, 33 skipped without it                                                                                       |
| Extension: `npm run build`              | Passed                                                                                                                                                                               |
| Browser: `npm run test:e2e`             | 11 passed in 28.5 seconds on 2026-12-18 in-process on SQLite, and 11 passed in 28.7 seconds with the API plus two worker processes on PostgreSQL (`AGENT_RUNTIME=queued`), after B05 |
| Formatting: `npm run format:check`      | Passed                                                                                                                                                                               |

## Defects reproduced and fixed

### 2026-12-18: ticket B05 (outbox, replay, idempotency)

| Risk                                                                                            | Handling                                                       | Verification                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On PostgreSQL a client cursor based on event ids skips an event whose transaction commits late. | Outbox rows are numbered by a single publisher once committed. | A test holds a transaction open with a lower event id while a later one commits: the reader gets both, numbered in commit order. Breaking the store to use event ids makes it fail.               |
| Two publishers number the same events or leave gaps.                                            | The `stream_head` row lock serializes publishers; others skip. | 6 concurrent publishers over 30 events: seq 1 to 30 exactly.                                                                                                                                      |
| A reconnecting client misses or repeats events.                                                 | Replay from the client's cursor; the client ignores seen seqs. | Reconnect test on SQLite and PostgreSQL; the browser workflow checks that the extension's cursor advances (and fails with the extension's handler disabled).                                      |
| A retried approval or Stop acts twice.                                                          | Idempotency key recorded atomically with the change.           | Concurrent duplicate approvals dispatch once; a late repeated pause does not pause again; duplicate creates from two API processes yield one task, including a deterministic version of the race. |

A lost-wakeup bug in the stream pump (a wake arriving just as a drain finished was dropped) was found by these tests and fixed. Each guarantee was checked against a deliberately broken version (event-id cursor, no outbox row, key not recorded, no key re-check in create, a pump that forgets its cursor); the matching tests failed every time. In the queued browser run all 101 events passed through the outbox and the extension recorded 24 idempotency keys.

### 2026-12-18: ticket B04 (API/worker split)

| Risk                                                                               | Handling                                                                                            | Verification                                                                                                |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| A worker's model decision overwrites a takeover committed by the API.              | Revision check on every commit; the API's change wins and the worker's in-flight call is cancelled. | Revision contract test on all three stores; takeover-during-model-call test (no command sent, task paused). |
| A stalled worker wakes up after its lease expired and dispatches a second command. | Every worker commit is fenced by its lease token.                                                   | Stalled-worker test: exactly one command journaled and delivered.                                           |
| A worker crashes mid-step and the task is never worked on again.                   | Jobs whose lease expired are claimable again; the job is written with the change that needs it.     | Crashed-claim test: a second worker resumes the task.                                                       |
| Two workers take the same job.                                                     | `FOR UPDATE SKIP LOCKED` claims.                                                                    | 8 concurrent claimers over 24 jobs: each claimed exactly once.                                              |

Each guarantee was also checked against a deliberately broken store or runtime (no fencing, no revision check, no cancellation on takeover, no reclaiming of expired leases, a release that drops new step requests); the matching test failed every time. The queued browser run was checked with zero workers, where the first workflow fails, to confirm that the passing run's steps were executed by the worker processes.

### 2026-12-18: milestone M2 (PostgreSQL)

| Risk found                                                                                                                                                        | Handling                                                                                             | Verification                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `jsonb` reorders object keys, which would change approval fingerprints and fail every approval after a round trip; it also rejects NUL characters from page text. | Documents and free text use `json`; fingerprints hash key-sorted JSON on both backend and extension. | Store round-trip test (key order, NUL, non-ASCII) on both stores; fingerprint key-order test; parity test approves an action from a stored task. |
| Concurrent backend starts could both migrate.                                                                                                                     | Migrations run in one transaction under a PostgreSQL advisory lock.                                  | Two concurrent `migrate` calls apply version 1 exactly once.                                                                                     |
| `pg_ctl start` passes its output handles to the server on Windows, which kept callers waiting.                                                                    | The test-cluster script starts it with ignored output.                                               | `npm run db:test:start` returns at once.                                                                                                         |

The parity test was checked against a deliberately broken adapter (one that drops `lastResult`) and failed as expected.

### 2026-12-17: milestone M1

| Defect                                                                                                                                | Fix                                                                                                          | Verification                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Inside a sandbox that denies `taskkill`, Playwright could not stop its `webServer`, so the browser run hung after the tests finished. | `tests/e2e/global-setup.ts` starts the backend as one direct child process and stops it with `child.kill()`. | Full suite exits in about 30 seconds inside the Codex sandbox; port 4318 is free afterwards. |
| A store that failed to open (for example, a newer database schema) kept the SQLite file locked.                                       | The adapter closes its connection when opening fails.                                                        | `tests/store.test.ts` newer-schema test, which deletes the database afterwards.              |
| A commit reusing another device's task id overwrote that task.                                                                        | The upsert only updates rows owned by the same device; otherwise the commit fails and rolls back.            | Store contract test.                                                                         |
| With an asynchronous store, a takeover and a command result arriving together could overwrite each other.                             | The runtime serializes every read-modify-commit per task and never holds the lock across a model call.       | `tests/contracts.test.ts` races takeover against the result 20 times, alternating order.     |

### 2026-12-17: before M1

| Defect                                                                                                                      | Fix                                                                                                       | Verification                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| A task start waiting for a page observation could proceed after Stop.                                                       | Invalidate pending intent on Stop and check it after observation, before sending a task request.          | Failing worker test reproduced the creation; it now confirms no create RPC is sent.                |
| Resume waiting for an observation could override a newer Stop.                                                              | Check the captured intent before resuming or rearming execution.                                          | Failing worker test now confirms the task remains paused and no resume RPC is sent.                |
| Offline cancellation was replaced by the backend's older paused state on reconnect.                                         | Persist pending cancellation locally, apply it before restoring the task, and reject older task versions. | Worker regression confirms both local and backend tasks remain cancelled after reconnect.          |
| Invalid resume and correction snapshots aborted the current model request before validation failed, leaving the task stuck. | Validate tab/session bindings before aborting or updating task state.                                     | Two backend regressions confirm the original step remains live and reaches its next user question. |

The build also failed because the native resolver attempted to enumerate an inaccessible ancestor directory under the current sandbox. A resolver confined to project source and installed dependencies now builds successfully with explicit configuration. Browser tests use a separate extension build and port 4318, so they can coexist with the demo on port 4317. A preflight check now reports missing Chromium before starting the test backend.

The new worker harness executes the actual bundled background script with controlled Chrome APIs and transport, connected to the real task runtime and SQLite store. It verifies cancellation ordering and recovery without claiming to emulate Chrome completely.

### 2026-12-16

Each defect was reproduced by a failing test before the corresponding fix.

| Defect                                                                                                                  | Fix                                                                                                                        | Regression coverage                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A delayed final speech transcript could enter the task runtime after the microphone was disabled.                       | Recognition callbacks check the active session, listening state, and playback state before delivering text.                | `late voice results after microphone stop cannot create a task`                                |
| A completion callback from an older spoken response could restart recognition while a newer response was still playing. | Playback callbacks carry a version; old or duplicate callbacks cannot affect the current playback.                         | `a previous speech completion cannot reopen the microphone during newer playback`              |
| An old speech-recognition error could disable a newly started microphone session.                                       | Recognition errors and restart timers verify the session and recognition instance.                                         | `old recognition errors cannot shut down a new microphone session`                             |
| An expired authorization could not be declined, leaving the review in a waiting state.                                  | Expiry prevents approval; declining a matching pending action remains possible.                                            | `expired authorization can still be declined without dispatching its action`                   |
| A transport disconnect revoked execution but left a pending approval card and waiting status visible.                   | The extension immediately marks the local task paused, drops pending review, and records any in-flight outcome as unknown. | `transport disconnect clears pending review locally and reconnect never resumes automatically` |

## Browser workflow coverage

Tests ran in isolated Playwright Chromium profiles with the actual unpacked extension and local backend. They did not use the user's normal browser profile or external accounts.

1. Fill a form through chat, review file transfer, transmit actual file bytes, review submission, submit once, and verify the website receipt.
2. Take over a pending task, manually edit the page, resume from a fresh observation, and decline the next action.
3. Answer website questions in guide mode while leaving form fields unchanged.
4. Complete consecutive tasks in one document without reusing an obsolete control epoch.
5. Close the panel and verify that its pending task pauses.
6. Start a task from an injected final voice transcript and pause it with voice takeover.
7. Follow an approved link through a full document navigation and continue preparing the form without repeating the click.
8. Change a field after review and verify that approval is rejected and no submission occurs.
9. Reject a file larger than 5 MB before registration or transfer.
10. Verify that password, one-time-code, and card-number field values do not appear in the observation payload.
11. Drop the authenticated transport, clear pending review locally, reconnect, and verify that execution does not resume automatically.

## Other coverage

- Local controller rejection of stale tasks, tabs, snapshots, documents, browser sessions, control versions, and expired commands.
- Guide-mode restrictions and separate authorization for uploads and button clicks.
- Authorization binding to file hashes, observed field values, document identity, link destinations, and website origin.
- Restricted navigation schemes and literal local network addresses.
- SQLite recovery, unknown outcomes after interruption, and replayable events.
- A delayed model decision being discarded after takeover.
- Completion claims lacking page evidence being rejected.
- API rejection of missing credentials, foreign origins, and unexpected Host headers.
- Model requests and response validation against a local HTTP fixture, including rejection of unsupported tools.

## Environment and test setup

The original browser suite required port 4317 to be free. The updated configuration builds a test extension pointing to an isolated backend on port 4318 and uses its own database. The running application server does not need to be stopped.

Earlier on 2026-12-17, browser runs inside the Codex sandbox were blocked: its offline sandbox account has no network access (`EACCES`), and it could not see the installed Chromium. Enabling `network_access` for Codex's workspace sandbox fixed the network; the sandbox can read the existing Playwright Chromium. The suite now runs there unchanged.

The backend for browser tests is started by `tests/e2e/global-setup.ts`, not Playwright's `webServer` option, because the sandbox denies the `taskkill /T` that `webServer` uses to stop it.

Tests use temporary browser profiles and test data under the workspace's `work` directory. The user-facing source archive excludes runtime databases, local tokens, `.env`, and dependencies.

## Limits of this result

Real microphone capture, speech-service availability, acoustic interruption, and recognition accuracy were not tested. Voice tests use controlled recognition callbacks and final transcripts. External AI credentials were not supplied; the model adapter was validated against a local HTTP fixture and the browser workflows used the deterministic demo provider.

These results establish behavior on the included local website and tested failure cases. They do not establish general compatibility with arbitrary websites, full-duplex voice, hosted multi-user operation, or production readiness. Sensitive-input exclusion remains heuristic.

## Reproduce

Run from the source directory:

```powershell
npm run format:check
npm run check
npm run setup:browser
npm run test:e2e
```

The setup command needs browser-download network access. The normal unpacked extension is built into `extension/`; the browser suite builds its isolated copy into `work/e2e-extension` in the surrounding workspace. The demo can remain running during tests.
