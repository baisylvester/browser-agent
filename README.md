# Browser Agent

## Translucent chat overlay

The floating, translucent chat agent is in **[overlay/](overlay/README.md)**. It is a standalone WXT extension and local Claude server. Start here to use the chat box over a website:

```powershell
cd overlay
npm ci
Copy-Item server/.env.example server/.env
# Set ANTHROPIC_API_KEY and your available ANTHROPIC_MODEL in server/.env.
npm run build
npm run dev:server
```

It supports voice (including free local speech-to-text) and can also be [embedded in your own site](overlay/README.md#embed-it-in-your-own-site). [Maturity](overlay/README.md#maturity) lists what has been tested and what has not.

Load `overlay/extension/.output/chrome-mv3` as an unpacked Chrome extension, then open a website and click its toolbar button. See the [overlay setup and verification](overlay/README.md) for details.

The side-panel application below remains a separate implementation, with its own dependencies, backend (port 4317) and optional screenshot vision. The overlay uses port 8787 and DOM tools.

## Side-panel application

A runnable local MVP of the browser assistant architecture. It includes a Chrome extension, persistent backend task runtime, chat, browser-native voice, authorized document uploads, and a local evaluation website.

## Quick start

Requirements: Node.js 24 or newer, npm, and desktop Chrome. Development was verified on Windows with Node.js 26.13.0. No API key is needed for the included deterministic demo.

From this project directory:

```powershell
npm ci
npm run build
npm start
```

The backend listens on `http://127.0.0.1:4317`. On first start it creates `data/local-token.txt`. Read that file locally and copy its contents into the extension's Backend token field. The token is not printed in server logs.

Install the unpacked extension:

1. Open `chrome://extensions` in Chrome.
2. Enable Developer mode.
3. Choose **Load unpacked** and select this project's `extension` directory.
4. Open [the demo website](http://127.0.0.1:4317/demo).
5. Click the extension toolbar icon to open the side panel. Pin the icon if necessary.
6. Paste the local token and click **Connect backend**.
7. Select the demo website from Website tab and click **Bind tab**.
8. Optionally attach a small document before starting the task.
9. Send: `Complete the demo application with name Alex Morgan and email alex@example.com, attach my file, and submit.` Omit “attach my file” when no file is selected.
10. Review the upload and submission separately. The task completes after the website displays its receipt.

After editing extension code, run `npm run build`, reload the extension in `chrome://extensions`, and reopen its panel. `npm run dev` watches backend code only.

## Real AI on other websites

The default `demo` provider is deterministic and operates only on the included `/demo` website. It is not a general language model.

To use a model with a Chat Completions compatible API:

```powershell
Copy-Item .env.example .env
```

Set these values in `.env`, then restart the backend:

```dotenv
MODEL_PROVIDER=compatible
MODEL_BASE_URL=https://api.openai.com/v1
MODEL_API_KEY=your-server-side-key
MODEL_NAME=your-supported-model-id
```

Choose a model supporting JSON object responses and `max_completion_tokens`, or adapt `packages/model.ts` for the provider's equivalent. For Anthropic, set `MODEL_BASE_URL=https://api.anthropic.com/v1` and `MODEL_NAME=claude-sonnet-5-5`. Its compatibility endpoint rejects `json_object`, so the adapter uses strict `json_schema` with a decision envelope, then validates the decoded decision locally, including length bounds. If using an organization-scoped personal or service-account key, also set `MODEL_WORKSPACE_ID` to the workspace ID required by Anthropic. Model requests contain sanitized website observations, recent conversation, and file metadata. They do not include attachment bytes. Provider API keys stay in the backend.

In the extension, bind a website and grant access when Chrome prompts. Ask a question or give a task. The browser adapter uses the top document's DOM; it cannot control every website.

The provider adapter is tested against a local HTTP fixture and the opt-in live workflow described under Verification. On 2026-12-18, Claude Sonnet 5.5 passed screenshot chart recognition, changed-image recognition, exact form filling without submission, and Stop/tab-switch checks through the running backend and an isolated Chromium extension.

## Screen vision (eyes)

Enable **See browser screen** in the extension panel to give the agent an image of the visible website viewport with each task observation, including after browser actions. Expand **Latest screen capture** to inspect the image. This is step-by-step vision, not a continuous video stream. It sees the bound website, not browser toolbar UI, other tabs, desktop apps, or this chat's separate browser surface.

1. Configure `MODEL_PROVIDER=compatible` and an image-capable `MODEL_NAME` that accepts Chat Completions `image_url` content parts. The deterministic demo does not interpret images.
2. Rebuild (`npm run build`) and reload the unpacked extension at `chrome://extensions` after upgrading; restart the backend too.
3. Activate the website and click the extension toolbar icon on that page. This grants Chrome's temporary `activeTab` permission for capture. Bind that same tab and enable **See browser screen**.
4. Keep that website active in the focused browser window. Send a task such as “Describe the chart visible on this page.” Resume a paused task after changing the vision setting.

Images are JPEGs resized to at most 1600 pixels on the longest edge, at most 1,000,000 data-URL characters each. Captures are serialized with at least 600 ms between capture calls. Failed captures or detected page/tab/control changes stop that observation instead of silently using an old image. Animated content can change between the DOM observation and screenshot. Chrome may require another toolbar click after cross-origin navigation. Closing the panel or restarting its worker turns capture off. Stop and Take over cancel in-flight observations; pixels already sent remain in task history.

Screen images contain the visible page, including text and embedded frames that the DOM observer may omit. They are not redacted. When enabled, they are sent to the configured model endpoint and stored with tasks in the selected local SQLite or PostgreSQL database. The extension keeps image bytes out of its durable command journal. Turn vision off for subsequent observations that should use DOM text only; turning it off does not delete previous captures.

Vision adds visual understanding; actions still use the existing DOM element references and approval rules. Elements carry CSS bounding boxes to connect the image to controls. Targets in canvas or unsupported embedded frames require manual help. Completion still requires evidence from the page text or title. The protocol follows [Chrome's visible-tab capture API](https://developer.chrome.com/docs/extensions/reference/api/tabs#method-captureVisibleTab) and [Chat Completions image inputs](https://developers.openai.com/api/docs/guides/images-vision).

## Interaction and control

| Feature     | Behavior                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Guide       | Answers website questions and permits highlighting/scrolling; does not fill forms.                                                 |
| Assist      | Prepares fields and requests review of file transfer and clicks.                                                                   |
| Delegate    | Uses the same conservative effect checks in this release; routine text entry runs automatically.                                   |
| Stop        | Revokes local execution immediately, then synchronizes the paused state with the backend.                                          |
| Take over   | Revokes queued actions and returns control to the user. Manual keyboard/pointer input in the controlled page also pauses the task. |
| Resume      | Reads the current page again before replanning. Review the page first if an earlier effect is uncertain.                           |
| Cancel      | Ends the task. Already transmitted website effects cannot be undone.                                                               |
| Alt+Shift+S | Stops execution through the extension command, unless Chrome or the OS intercepts the shortcut.                                    |

Actions remain bound to their selected tab. Switching to a different tab conservatively pauses a running task. Closing the panel pauses its task. Reconnection does not automatically arm execution.

After a browser restart, cancel the old task and create a new task after rebinding the website. This avoids trusting potentially recycled tab IDs. A service-worker restart within the same browser session can restore task state, but requires an explicit resume and may require files to be reattached in a new task.

### Files and confirmations

Attach files before starting a task. The maximum is 10 files, 5 MB each. Byte content stays in extension-worker memory until transferred to the selected website. File metadata and hashes are part of the task record.

File transfer requires a separate review because selecting a file may immediately upload it. Review cards bind to the task, observed page, current field values, destination where detectable, and file hash. Grants expire after two minutes and are consumed once. Any observed page change invalidates the grant; decline or stop, then resume to refresh the task.

For script-driven buttons, only the website origin is known before execution; the extension does not intercept every network request or guarantee the website's ultimate processing destination. Use supported, trusted workflows.

### Voice

Click **Talk** to start the browser's SpeechRecognition implementation, when available. Final transcripts enter the same task runtime as chat. Partial transcripts do not execute actions.

Voice task controls:

- “Stop,” “pause,” or “stop the task.”
- “Take over” or “handoff.”
- “Continue” or “resume.”
- “Stop talking” or “stop speech,” while recognition is active.

Enable **Read replies aloud** for browser speech synthesis. This release uses half-duplex speech: recognition pauses while the assistant speaks to avoid interpreting its own output as a user command. Use **Stop speech**, **Stop**, or the keyboard shortcut during spoken playback. The microphone resumes afterward if listening was enabled.

Voice availability and recognition quality depend on Chrome and its speech service. Real microphone recognition was not validated in this environment; automated tests inject final transcripts. Browser speech recognition may use a browser vendor's remote service. Voice stops when the panel closes, and file/submission approval requires the visible review buttons. Full streaming voice with reliable spoken interruption and voice approvals remains a follow-up.

## Code map

```text
apps/api/                 Fastify API, authenticated WebSocket
apps/worker/              Runtime worker process for AGENT_RUNTIME=queued
packages/runtime/         Task runtime (shared by API and worker) and the job-claiming Worker
packages/store/           TaskStore interface, SQLite and PostgreSQL adapters, job queue, migrations
db/migrations/postgres/   PostgreSQL migrations with rollback scripts
apps/extension/           React panel, service worker, DOM observer/tools, native voice
apps/fixture/             Local application form with actual byte-upload and receipt endpoints
packages/contracts.ts    Validated task, command, observation, and result schemas
packages/policy.ts       Effect classification, destinations, authorization fingerprints
packages/controller.ts   Local task/tab/document/session/epoch checks
packages/model.ts        Demo provider and configurable model adapter
scripts/build.mjs        Builds the unpacked extension without remote executable code
tests/                   Safety, recovery, provider/API tests and browser workflows
docs/                    Architecture plan and implementation status
extension/               Generated, loadable Chrome extension
```

## PostgreSQL

Set `DATABASE_URL` in `.env` to a PostgreSQL database (tested with PostgreSQL 18). Pending migrations from `db/migrations/postgres/` are applied when the backend starts. A configured but unreachable database stops startup; it never falls back to SQLite.

```powershell
npm run db:status     # applied schema version
npm run db:migrate    # apply pending migrations
npm run db:rollback   # revert the latest migration (deletes the data it created)
```

Tasks, messages, the command journal and events are separate tables. Documents such as page observations use the `json` type, which keeps their exact text. Existing SQLite data is not copied into PostgreSQL.

To run the PostgreSQL tests, start a disposable local cluster (it uses `initdb` and `pg_ctl` from your PostgreSQL install, keeps data in `../../work/pg-test`, listens on 127.0.0.1:54329 and trusts local connections, so use it only for test data):

```powershell
npm run db:test:start
$env:TEST_DATABASE_URL = 'postgres://postgres@127.0.0.1:54329/postgres'
npm test
npm run db:test:stop
```

Without `TEST_DATABASE_URL` the PostgreSQL tests are skipped.

## Runtime workers

By default the API runs each task's model steps itself (`AGENT_RUNTIME=in-process`). With PostgreSQL you can move those steps into separate worker processes:

```powershell
$env:AGENT_RUNTIME = 'queued'   # in .env for real use, with DATABASE_URL
npm start                       # API: browser connection, approvals, control
npm run worker                  # one or more workers, in other terminals or machines
```

- Every change that needs a model step stores a job in the same transaction, so a task is never left running with nobody to work on it.
- A worker claims a job with a 30-second lease that it renews while the step runs. If the worker crashes or stalls, the lease expires and another worker runs the step again.
- Every write a worker makes is checked against its lease. A worker whose lease expired cannot dispatch a command, even if it wakes up later, so a command is never sent twice.
- Every task change is checked against the revision it read. A Stop, Take over or user message committed by the API always wins over a model decision that arrives later, and the worker's in-flight model call is cancelled.
- Only the API talks to the browser. It delivers commands that workers journal, and it keeps handling Stop and Take over when no worker is running. Local Stop in the browser never depends on the backend.
- Run one API process. Workers can be scaled out.

## Event stream and safe retries

- **Event stream.** Every task event reaches the extension in order, each exactly once, even across reconnects. The extension stores the number of the last event it processed and sends it when it reconnects; the backend replays everything after it. A first connection starts from now rather than replaying history.
  - With PostgreSQL, each event is written to an outbox in the same transaction, and a publisher numbers events in the order they were committed. Event ids cannot serve as the cursor there, because a transaction that started earlier can commit later.
- **Idempotency keys.** Create, control (Stop, pause, take over, resume), approve and message requests can carry an idempotency key: `idempotencyKey` in the payload, or an `Idempotency-Key` header over HTTP. A repeat of the same request returns the task without acting again, so a retried approval never dispatches twice. Reusing a key for a different request is refused. The extension adds a key to each of these requests, and a Stop that is resent after a reconnect keeps its key. Keys are kept for 24 hours.

## Persistence and security boundary

This is a single-owner, loopback-only development application. The shared local token authenticates the operator; device IDs partition task records but are not separate user identities. Do not expose this service publicly or share its token as if it provided multi-user isolation.

The backend stores tasks behind the `TaskStore` interface in `packages/store/`. By default it uses SQLite WAL in `AGENT_DATA_DIR`; set `DATABASE_URL` to use PostgreSQL instead (see below). Both stores write each task change and its event atomically, run schema migrations at startup, and refuse data written by a newer version. It persists tasks, messages, sanitized observations, commands, results, and evidence. The local database is not application-encrypted. On restart, interrupted tasks become paused; uncertain effects remain explicit.

The browser independently checks action mode, file identity, grant fingerprint, expiry, tab, browser session, document, snapshot, task, and control version. Commands are journaled before dispatch. Duplicate command IDs are not executed again. Unknown outcomes pause the task instead of triggering blind retries. Clicking successfully does not itself prove completion; final responses need a quote present in the current page observation. This is an evidence check, not a guarantee of semantic correctness.

Known sensitive controls such as password, hidden, one-time-code, and card-number inputs are excluded. Redaction is heuristic, and visible page text can still contain personal information. Bind only pages whose relevant content may be shared with the configured model provider. Browser cookies are not exported.

The service rejects foreign web origins and unexpected Host headers. Optionally set `EXTENSION_IDS` to the installed extension ID for a stricter WebSocket/API origin allowlist. The token remains required. The extension has no arbitrary shell, JavaScript-evaluation, or model-supplied network-fetch tool.

Local task data remains until removed. For a clean reset, stop the backend, remove this project's `data` directory, and clear the extension's stored data or reinstall it. A new local token will be generated. Do not remove data while a task is running.

## Verification

```powershell
npm run check
npm run setup:browser
npm run test:e2e
```

`check` runs TypeScript validation, unit/integration tests, and the extension build. Browser tests use Playwright's isolated Chromium profile with the actual unpacked extension and actual local backend. They do not use your normal Chrome profile or external accounts. Test artifacts are written into the workspace's `work` directory.

The browser suite builds a separate test extension and starts its own backend on port 4318 (see `tests/e2e/global-setup.ts`). The normal demo on port 4317 can remain running. Test extension output goes into the workspace's `work/e2e-extension` directory. The suite checks that Chromium is installed before starting; use `npm run setup:browser` if it is missing. Browser downloads require network access.

Covered workflows: filling/uploading/submitting with a receipt, separate transfer and submission authorization, takeover/resume/decline, guide-mode read-only behavior, repeated tasks in one document, panel closure, and voice-transcript takeover. Safety tests cover stale commands, destination changes, file hashes, forbidden navigation, persistent recovery, delayed-model cancellation, completion evidence, and API access controls.

See [implementation status](docs/implementation-status.md) for actual verification results and remaining work.

To test real screenshot interpretation against your already configured and running backend, set `AGENT_LIVE_PROJECT` to that project directory and run `npm run test:live`. This opt-in test makes paid model calls using synthetic charts, verifies changed pixels and answers, and checks Stop and tab switching in an isolated Chromium profile. Only its disposable test extension receives broad capture access; normal toolbar-based permission in your installed Chrome extension still needs a manual check. Test artifacts go into `work/live-vision-results`. The test reads the backend token locally and never prints credentials.

## Remaining architecture work

- User accounts and tenant scoping (B06). Worker processes, the outbox and idempotency keys exist (B04, B05).
- User accounts, per-user/device credentials, managed secrets, retention/deletion APIs, and production deployment.
- Provider-backed streaming speech, offscreen media lifecycle, and validated full-duplex interruption.
- Optional debugger/CDP adapter, frames, shadow DOM, custom widgets, and website-specific adapters. Opt-in screenshot vision is implemented above.
- Native companion for explicitly permitted folder discovery and managed-browser workflows.
- Broader compatibility evaluation. This release was tested on controlled local workflows, not arbitrary websites.

The [original implementation handoff](docs/implementation-handoff.md) describes the target architecture; it is not a claim that every planned feature is implemented.

## Primary API references

- [Chrome Side Panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)
- [Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
- [Service-worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)
- [Browser speech recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)
- [Chat Completions API](https://developers.openai.com/api/reference/resources/chat)
- [Playwright extension testing](https://playwright.dev/docs/chrome-extensions)
