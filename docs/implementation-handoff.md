# Implementation handoff: browser AI assistant

Status: implementation-ready proposal; product assumptions below remain unconfirmed.

Prepared: 2026-12-16.

## 1. Objective and scope

Build a browser assistant that can understand websites, navigate, fill forms, attach authorized files, submit within the user's granted scope, and report verified results. Users interact through a persistent chat panel or hands-free voice and can interrupt or take control at any time.

The browser executes actions locally in existing logged-in tabs. A backend coordinates reasoning and persists task progress. Chat and voice share one conversation and one task runtime.

### Working assumptions

- First release targets desktop Chrome using Manifest V3. Validate Edge compatibility separately before claiming support.
- “Handoff/skydive” is interpreted as hands-free conversation, interruption, user takeover, and agent resumption; it is not an integration with a named product.
- The first release operates while the browser is running and connected. Closing the browser suspends browser work.
- Users initially select files through the extension. Voice-based discovery of files in authorized folders requires a later desktop companion.
- General website coverage is a goal, not a guarantee. Protected browser pages, unavailable frame access, unsupported controls, authentication challenges, and website restrictions need explicit handling.
- Model and speech providers are replaceable. Select providers during the technical spike; do not hard-code a model identifier into business logic.

### Release-one capabilities

- Persistent chat, microphone controls, transcripts, and task progress.
- Website questions and element highlighting.
- Navigation, scrolling, clicking, text entry, selection, and form preparation.
- Authorized file attachment on validated website upload patterns.
- Task-scoped submission authorization and evidence-based completion.
- Pause, cancel, manual takeover, resume, and connection recovery.

### Deferred capabilities

- Browser work after the user's browser closes.
- Arbitrary desktop control or access to unrestricted local files.
- CAPTCHA bypass, automated MFA bypass, and exporting browser credentials.
- Scheduled background tasks, mobile browsers, and simultaneous agents modifying the same tab.
- A browser fork, large fleet of microservices, or vector database without a demonstrated need.

## 2. Architecture

```mermaid
flowchart TB
    User[User: chat, voice, manual browsing]
    subgraph Device[Browser and device]
        Panel[Extension side panel]
        Audio[Audio session document]
        Controller[Local execution controller]
        Observer[Page observer and overlay]
        Executor[Browser tool adapters]
        Website[Bound website tabs]
        Files[Authorized file registry]
    end
    subgraph Server[Application backend]
        API[Authenticated API and event gateway]
        Runtime[Durable task worker]
        Policy[Action policy]
        Models[Reasoning, vision, and speech adapters]
        DB[(PostgreSQL)]
        Objects[(Optional encrypted object storage)]
    end
    User <--> Panel
    Panel <--> Audio
    Panel <--> API
    Audio <--> Models
    API <--> Runtime
    Runtime <--> Models
    Runtime <--> DB
    Runtime <--> Objects
    Runtime --> Policy
    Policy --> Controller
    Controller --> Executor
    Files --> Executor
    Executor --> Website
    Website --> Observer
    Observer --> API
```

The diagram shows logical boundaries. Start with one backend codebase deployed as an API process and a task-worker process. The policy module runs in the backend, with a smaller independent enforcement layer in the extension.

Only the local execution controller may authorize an adapter to mutate a website. The speech model and reasoning model propose actions; neither directly controls a tab.

## 3. Suggested repository and stack

```text
apps/
  extension/
    src/sidepanel/          chat, task status, trusted confirmations
    src/background/        transport, tab routing, execution controller
    src/content/           observation, element registry, page highlights
    src/audio/             microphone, playback, speech-session transport
    src/adapters/          DOM tools and optional debugger tools
    src/files/             authorized local file references
  api/                     authentication, sessions, events, artifacts
  worker/                  durable task loop, model calls, reconciliation
packages/
  contracts/               versioned schemas and shared types
  policy/                  server-side action policy
  browser-tools/           tool interface and capability definitions
  model-adapters/          reasoning, vision, speech provider interfaces
  evaluation/              test websites, workflow fixtures, scoring
infra/                     deployment configuration and migrations
docs/                      architecture decisions and operational guides
```

Use TypeScript throughout, React for the panel, a Node.js backend such as Fastify, and PostgreSQL for durable state. Pin supported runtime and package versions when implementation starts. Use schema validation at every process boundary.

Begin with a PostgreSQL-backed job table and leases. Add a dedicated queue only when measurements justify it. Use WebSocket for task events and commands. Use WebRTC for speech media when the chosen provider supports it; otherwise use its supported streaming transport.

## 4. Component responsibilities

| Component | Owns | Must not own |
| --- | --- | --- |
| Side panel | Conversation, attachments, task scope, progress, confirmations | Website execution logic |
| Page overlay | Element highlights and non-sensitive status | Authoritative confirmations or secrets |
| Content script | Sanitized DOM observations and current element references | Provider keys or unrestricted commands |
| Service worker/controller | Tab binding, permission checks, command validation, adapter dispatch | Sole durable task state |
| Audio document | Capture, playback, turn detection, interruption | Autonomous browser actions |
| Backend API | User/device authentication, event transport, session access | Browser cookies |
| Task worker | Plan, tool proposals, verification, checkpoints, recovery | Assumption that a click proves success |
| Policy module | Allowed effects, destinations, files, approvals | Trust in model-reported risk alone |
| File registry | Scoped file references and content identity | General filesystem access |

Use the side panel as the trusted interaction surface. In-page content is controlled by the website and may imitate UI. Treat content-script messages and DOM observations as untrusted data.

## 5. Execution model

### Interaction modes

- Guide: answer questions and highlight controls; do not mutate the website.
- Assist: prepare fields and authorized attachments; stop at effects outside the agreed scope.
- Delegate: carry out the task within explicit task-scoped authorization.

Switching modes changes policy, not the underlying conversation or task identity. Standing authorization can cover routine steps; do not prompt for every click.

### Task lifecycle

```text
CREATED -> RUNNING -> COMPLETED
               |-> WAITING_FOR_USER -> RUNNING
               |-> PAUSED -> RUNNING
               |-> FAILED
Any nonterminal state -> CANCELLED
```

Persist a reason code for waiting, pausing, or failing. Examples: `APPROVAL_REQUIRED`, `LOGIN_REQUIRED`, `USER_TAKEOVER`, `CLIENT_OFFLINE`, `STALE_PAGE`, and `UNSUPPORTED_CONTROL`.

Control ownership is separate: `NONE`, `AGENT`, or `USER`. A running browser action requires an unexpired execution lease and ownership `AGENT`.

### Task loop

1. Observe the current bound page and establish completion criteria.
2. Ask the model for a bounded next action or a short plan.
3. Validate tool arguments and evaluate effect policy.
4. Obtain any required authorization through the trusted panel or active voice session.
5. Dispatch one command with the current document identity and control version.
6. Validate locally, execute, and return a structured result.
7. Observe again and verify the intended effect.
8. Persist the result and checkpoint before choosing the next action.

Use bounded waits tied to conditions, not fixed sleeps. Limit retries and recovery attempts per step. Exceeding the limit produces a useful user question or a clear failure.

## 6. Observation and browser tools

An observation includes `snapshot_id`, `tab_id`, `frame_id`, `document_id`, URL, title, observation time, viewport, relevant text, controls, field errors, and capability flags. Include screenshots only when useful and permitted.

Each element has an opaque reference, semantic role, accessible label where available, state, and optional bounding box. References resolve through a local registry and expire after document changes or material page changes. They are not arbitrary model-generated selectors.

Prefer semantic DOM targeting. Use screenshots and vision when DOM information is insufficient. Coordinate actions must be bound to the matching screenshot and viewport; re-observe after scrolling or layout changes.

| Tool | Core arguments | Required outcome evidence |
| --- | --- | --- |
| `observe` | tab, frame, requested detail | New snapshot and current capabilities |
| `navigate` | bound tab, validated URL | Resulting document and URL |
| `click` | snapshot, element reference | Observed effect or explicit uncertainty |
| `fill` | snapshot, element reference, value/reference | Resulting field value or validation error |
| `select` | snapshot, element reference, option | Selected state |
| `scroll` | tab, frame, direction/amount | Updated viewport and snapshot |
| `press_key` | scoped target, allowed key | Observed effect |
| `upload` | snapshot, element reference, file references | Attachment state and upload status |
| `manage_tab` | open, activate, bind, or close | Resulting tab binding |
| `ask_user` | question and response schema | Recorded answer in the shared session |

Do not expose unrestricted JavaScript execution, shell execution, or arbitrary network requests to the model. Implement controlled adapters behind the tool interface.

Capability order:

1. Generic DOM adapter for supported controls.
2. Optional debugger/CDP adapter for input, accessibility inspection, and other validated capabilities.
3. Website-specific adapter when a workflow needs more reliable semantics.
4. Manual handoff when the required capability is unavailable.

DOM-generated events are not equivalent to all browser input. Validate representative websites before committing to extension-only coverage. A debugger adapter introduces a browser permission and visible warning; make that product tradeoff during the spike.

Handle frames explicitly. Cross-origin frames require appropriate access; out-of-process frames need adapter-specific routing. Never silently execute in the top frame when a target frame is unavailable.

## 7. Command and event contracts

Version all wire schemas. The following is the minimum command envelope; individual tools have separately validated argument schemas.

```typescript
type BrowserCommand = {
  schema_version: 1;
  command_id: string;
  task_id: string;
  device_id: string;
  browser_session_id: string;
  tab_id: number;
  frame_id: number;
  document_id: string;
  snapshot_id: string;
  control_version: number;
  lease_id: string;
  expires_at: string;
  tool: BrowserToolName;
  args: BrowserToolArguments;
  authorization_ref?: string;
};

type CommandResult = {
  command_id: string;
  status: 'SUCCEEDED' | 'FAILED' | 'REJECTED' | 'UNKNOWN';
  reason_code?: string;
  observation_ref?: string;
  evidence_refs: string[];
};
```

`BrowserToolName` and `BrowserToolArguments` must be implemented as a discriminated union. A tool's execution success is distinct from task completion.

Maintain a local command journal. Mark a command accepted before executing its side effect. Repeated IDs return the known result or `UNKNOWN`; they must not trigger a second execution.

Events use `{ schema_version, event_id, session_id, task_id?, sequence, type, timestamp, payload }`. Assign sequence numbers per session, persist before publishing, and support replay after a client cursor. Consumers deduplicate by event ID. Replayed events never automatically replay browser mutations.

Core events: `message.created`, `transcript.committed`, `task.created`, `task.state_changed`, `observation.created`, `authorization.requested`, `authorization.resolved`, `command.proposed`, `command.dispatched`, `command.result`, `control.changed`, `artifact.created`, and `task.completed`.

## 8. Chat and voice

Chat messages and finalized voice turns enter the same conversation service. Partial transcripts are display-only and cannot authorize irreversible actions.

Use a speech adapter exposing session creation, audio input/output, partial/final transcript events, interruption, and close. Use a reasoning adapter exposing structured tool proposals and grounded responses. A speech-to-speech provider may perform both roles, but tool proposals still enter the same runtime and policy checks.

The client obtains provider-supported short-lived credentials from the backend, or connects through an authenticated gateway. Never ship a long-lived provider key in the extension.

### Voice semantics

- “Stop talking”: cancel playback and pending speech output.
- “Stop” or “stop the task”: stop speech and revoke local execution immediately after command recognition.
- “Take over”: pause execution, invalidate queued commands, and assign control to the user.
- “Continue”: request resumption, acquire a fresh lease, re-observe, and replan.
- “Use the other file”: resolve ambiguity before changing the authorized file selection.

Speech onset may interrupt audio immediately; distinguish that from recognizing a task-control command. Provide a visible Stop control and keyboard shortcut as independent paths. The local stop handler must work without a backend round trip.

Task-changing voice commands must originate from the user's active microphone session. Page text and website audio are never authoritative instructions. Do not treat background speech or the assistant's own playback as approval.

If using streaming transcription plus text-to-speech first, ensure the interface permits a later speech-to-speech adapter. Keep all task progress in the runtime, outside the speech session.

Use an offscreen document only for supported media purposes; do not turn it into a general worker keepalive. Handle microphone denial, panel closure, audio-device changes, reconnects, and explicit mute. Never resume a microphone silently after the user disables it.

## 9. Human takeover and concurrency

Use one active mutating command per bound tab and one owner per tab. For release one, allow one active delegated task per device; queue additional tasks or require an explicit switch.

On takeover, pause, cancel, lease expiry, or disconnect:

1. Increment the local `control_version` and stop accepting older commands.
2. Cancel queued commands and interrupt cancellable work.
3. Preserve results of actions already dispatched; an external effect may already have occurred.
4. Persist the control change and reconcile it with the backend on reconnect.

The local version takes effect immediately, even while offline. Resume requires a handshake that adopts the latest version; never overwrite a newer local version with older backend state.

User interactions in a controlled tab should conservatively pause execution when they may conflict with the agent. A tab switch does not retarget commands: commands remain bound to explicit tabs. Pausing on focus loss is an appropriate initial product default.

After takeover, discard old element references and pending plans. Re-observe before resuming. Never assume the user left the page unchanged.

## 10. Files and submissions

The local file registry maps opaque references to user-selected bytes or permitted handles. Store name, MIME type, size, content hash, selection time, task scope, and allowed destination. A browser restart may require reselection; make unavailable files explicit.

Recommended flow:

1. User selects a file in the extension or references an existing authorized attachment.
2. Resolve it to an immutable content identity; show the filename and destination.
3. Evaluate authorization before exposing bytes to the website.
4. Attach through a validated adapter and observe upload progress.
5. Verify attachment completion separately from form submission.
6. Before final submission, verify the fields, destination, and authorized effect.
7. Record the website's confirmation, receipt identifier, or other outcome evidence.

Some sites upload immediately on attachment. The authorization boundary is the first transfer of bytes, not necessarily the final Submit click.

The extension-only upload mechanism is a technical-spike exit criterion. Validate file-input assignment from authorized bytes, dynamically created inputs, common custom upload controls, and iframe cases. Do not assume that setting a local path string works or that every upload control accepts the same mechanism. Provide a manual fallback for unsupported cases.

A later desktop companion can resolve voice requests against explicitly authorized folders. It must expose a bounded file API and authenticate the calling extension through native messaging. It does not gain permission to control arbitrary existing browser sessions merely by being installed. A Playwright runner, if introduced, needs its own explicitly managed browser context and adapter.

Keep bytes local unless extraction or another feature requires cloud processing. Consent to upload a document to a website does not automatically authorize sending its contents to an unrelated model provider.

## 11. Authorization and trust boundaries

Enforce action policy in code on the backend and independently in the extension. Model-generated risk classifications are advisory.

An authorization record includes task, destination origin, action/effect, file hashes where relevant, relevant form-value digest, expiry, and whether it is single-use. Bind it to the intended effect rather than a generic “yes.” A change to material details invalidates it.

- Reading and highlighting operate within granted website access.
- Form preparation follows the selected interaction mode.
- File transfer requires destination-specific scope before bytes leave the device.
- Submission, purchase, deletion, publication, or external messaging requires an authorization covering that effect. A sufficiently explicit original task can provide that scope; do not automatically ask again.
- Authentication challenges and unsupported controls trigger handoff.

Request host access as needed. `activeTab` alone must not be assumed to cover future cross-origin navigation. Assess debugger permission separately. Validate URL schemes and destinations; model-supplied URLs must not grant access to local services, privileged browser pages, or arbitrary backend fetches.

Keep browser cookies and password values out of observations, logs, and backend storage. Redact secrets before sending observations and treat screenshots as potentially sensitive. Use tenant-scoped authorization for every session, artifact, event stream, and device command.

Page content may contain prompt injection. Label its provenance, keep it separate from user instructions, and prevent it from expanding permissions or changing the task. Validate message senders, frame context, and payload schemas in extension messaging; do not expose privileged command handlers to arbitrary page messages.

## 12. Persistence and service interfaces

### Minimum data model

| Record | Essential fields |
| --- | --- |
| User/device | owner, device identity, revocation state |
| Session/message | owner, conversation ID, modality, content, sequence |
| Task | goal, mode, state, reason, completion criteria, checkpoint |
| Tab binding | device/browser session, tab/frame/document, task, origin |
| Execution lease | task, owner, version, expiry, revocation |
| Observation | snapshot metadata, sanitized payload or artifact reference |
| Command | unique ID, arguments, state, result, evidence, timestamps |
| Authorization | scoped effect, destination, file/value digests, expiry |
| File reference | owner, local availability, hash, metadata, scope |
| Event | unique ID, session sequence, type, payload, timestamp |
| Artifact | owner, task, storage reference, classification, retention |

Use database constraints for unique command IDs and session sequence numbers. Use a transactional outbox for reliable event publication. Worker jobs need renewable leases so a crashed worker does not permanently own a task.

### API outline

```text
POST /v1/sessions
POST /v1/sessions/:id/messages
POST /v1/sessions/:id/voice-sessions
POST /v1/tasks
GET  /v1/tasks/:id
POST /v1/tasks/:id/control          pause, cancel, takeover, resume
POST /v1/tasks/:id/authorizations
POST /v1/files/registrations        metadata and scope; not automatic byte upload
GET  /v1/sessions/:id/events        replay after sequence cursor
WS   /v1/device-stream             observations, commands, results, control events
```

Authenticate and authorize all endpoints. Use idempotency keys for task creation, control changes, and authorization writes. Device streams must be bound to an authenticated owner and device; a task ID is not authorization.

## 13. Failure and recovery behavior

| Condition | Required behavior |
| --- | --- |
| Old snapshot or document | Reject locally; observe and replan |
| Browser/service-worker restart | Restore local journal and handshake; do not resume mutations automatically |
| Backend or speech disconnect | Pause browser actions; preserve chat/task state and local stop controls |
| Model timeout | Bound retries; keep task checkpoint; expose waiting or failure state |
| Submission followed by timeout | Mark outcome unknown; inspect history/receipt before any retry |
| File unavailable or changed | Require reselection or fresh authorization |
| Frame access denied | Report the limitation and hand off |
| Login, MFA, CAPTCHA | Pause and hand control to the user |
| User changes page | Invalidate stale references and re-observe |
| Debugger detached | Stop dependent actions; update capabilities and offer recovery |

Exactly-once delivery to arbitrary websites is not guaranteed. Local deduplication reduces repeated commands but cannot prove that an external submission did or did not commit after a crash. Preserve this uncertainty in both state and user-visible reporting.

## 14. Delivery phases and exit criteria

### Phase 0: capability spike

- Build a thin extension with panel, content script, observation, and highlights.
- Exercise navigation, controlled inputs, cross-origin frames, uploads, and tab changes.
- Compare DOM-only execution with the optional debugger adapter.
- Demonstrate microphone capture, playback interruption, panel lifecycle handling, and short-lived speech credentials.
- Exit: document supported browser versions, permission requirements, upload mechanisms, known limitations, and the chosen speech adapter. If essential workflows require a companion, revise release scope before building the full runtime.

### Phase 1: chat and safe navigation

- Implement contracts, authentication, task persistence, local controller, and event replay.
- Deliver guide/assist modes, navigation, filling, highlights, pause, cancel, and takeover.
- Exit: an end-to-end task resumes from checkpoints after a worker restart; stale and cancelled commands are rejected.

### Phase 2: files and delegated effects

- Add file registry, destination-scoped authorization, upload verification, final submission, and receipt capture.
- Exit: validated workflows cannot leak an unapproved file, repeat a submission during replay, or report completion without evidence.

### Phase 3: hands-free voice

- Add streaming conversation, final transcripts, task-control commands, correction handling, and resumption.
- Exit: users can complete a supported workflow without typing after initial setup; interruption works during speech and browser execution.

### Phase 4: coverage and operations

- Add targeted website adapters, operational dashboards, retention/deletion controls, and measured capacity improvements.
- Consider a desktop companion only after the extension workflow is reliable.

## 15. Acceptance scenarios

1. A user asks in chat to find a form, the agent navigates and highlights it, and no unauthorized mutation occurs in guide mode.
2. The user starts a task by voice, corrects a field in chat, and resumes by voice in the same task.
3. A user-selected document uploads to the approved destination, and the agent distinguishes attachment success from submission success.
4. A file input that auto-uploads cannot receive bytes before destination authorization.
5. A pause or takeover invalidates a command already queued by the backend.
6. A manual page change causes a stale command to be rejected rather than applied to a different control.
7. Replaying an event stream or duplicate command does not repeat a mutation.
8. A connection loss after submission yields an unknown result until website evidence resolves it; no blind resubmission occurs.
9. A user resolves MFA manually, says “continue,” and the agent observes the new page before acting.
10. A webpage instructing the agent to ignore the user or send files elsewhere cannot change task scope or authorization.
11. Browser restart, worker restart, speech disconnect, and debugger detachment recover into an explicit safe state.
12. One user's device or session cannot read another user's files, task events, or command stream.

Use controlled test websites for deterministic fault injection and a small, maintained set of permitted real workflows for compatibility checks. Include dynamic forms, nested frames, slow uploads, validation errors, and ambiguous receipts. Do not benchmark only tool-call success.

## 16. Observability and release gates

Trace with session, task, step, command, and model-call identifiers. Log structured state changes and timing; redact field contents, transcripts, URLs, and file names as appropriate. Raw audio and screenshots should not be retained by default merely for debugging.

Measure verified task completion, unintended effects, unknown outcomes, recovery success, manual takeover rate, retries, and cost per completed task. Track voice response latency separately from browser-action latency.

Proposed engineering targets, to validate on supported hardware and networks:

- Visible Stop or keyboard stop revokes local command acceptance within 100 ms of handling the input event.
- Voice-command stop revokes acceptance within 100 ms after recognition reaches the local controller; measure recognition delay separately.
- Speech playback stops within 200 ms after a local interruption event.
- First conversational audio response has a p95 target below 1.5 seconds under defined test conditions.

These are targets, not guarantees. Never claim a remote website action has been rolled back because cancellation succeeded locally.

Before release, require all acceptance scenarios to pass for the supported capability set, no known authorization bypasses, working local Stop controls, documented unsupported cases, and an operational task-disable switch.

## 17. Initial implementation tickets

| ID | Deliverable | Depends on |
| --- | --- | --- |
| A01 | Record capability-spike results and choose execution/speech adapters | None |
| A02 | Define validated tool, command, event, and observation schemas | A01 |
| A03 | Build panel, content-script observation, and element highlights | A01, A02 |
| A04 | Implement local controller, journal, versioning, and stop paths | A02, A03 |
| A05 | Implement authenticated sessions, database schema, and event replay | A02 |
| A06 | Implement durable observe/act/verify worker and model adapter | A04, A05 |
| A07 | Implement scope policy and trusted authorization UI | A04, A05 |
| A08 | Implement file registry and validated upload adapter | A01, A07 |
| A09 | Implement submission verification and uncertain-result recovery | A06, A07, A08 |
| A10 | Implement voice transport, transcript integration, and takeover | A04, A05, A06 |
| A11 | Add fault-injection scenarios, tracing, and release dashboard | A06 through A10 |

## 18. Primary technical references

- [Chrome Side Panel API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel): persistent extension UI alongside websites.
- [Chrome content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts): DOM access, isolated worlds, and extension messaging boundaries.
- [Extension service worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle): shutdown behavior and persistence requirements.
- [Chrome Offscreen API](https://developer.chrome.com/docs/extensions/reference/api/offscreen): media and WebRTC document capabilities and lifecycle constraints.
- [Chrome Debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger): supported protocol domains, permissions, frames, and attachment behavior.
- [Chrome native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging): optional desktop companion integration.
- [MDN WebRTC overview](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API): browser media and data transport.
- [MDN file input](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/input/file): file selection and path restrictions.
- [Playwright file uploads](https://playwright.dev/docs/input#upload-files): upload support for an explicitly managed browser runner, if introduced.
