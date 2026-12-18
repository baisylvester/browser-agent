# Handoff — Finish the Target Architecture (from MVP 0.1.0)

Purpose: a build-ready plan to close the gap between the **shipped local MVP** and the
**target architecture** described in [`implementation-handoff.md`](./implementation-handoff.md)
and tabulated in [`implementation-status.md`](./implementation-status.md).

This document is *additive and concrete*: each workstream names the exact files to change,
the typed contracts to add, the migration path, and the tests that must be green before it is
called done. Follow the existing repo conventions: **TypeScript, Zod at every process boundary,
camelCase wire fields** (as in `packages/contracts.ts`), Fastify backend, MV3 extension.

## 0. Baseline — what is already green (do not rebuild)

| Capability | Source of truth | Status |
| --- | --- | --- |
| MV3 extension, React side panel, element highlights | `apps/extension/panel.tsx`, `content.ts` | shipped |
| Observe→decide→review→act loop, mode policy, single-use grants, control epoch | `apps/api/runtime.ts`, `packages/policy.ts`, `packages/controller.ts` | shipped |
| Command journal + duplicate suppression + takeover/pause/resume/cancel | `apps/extension/background.ts`, `runtime.ts` | shipped |
| SQLite WAL, atomic task/event commit, event replay, restart recovery | `apps/api/store.ts` | shipped |
| Loopback auth (Bearer + timing-safe), origin + Host guards, evidence-based completion | `apps/api/server.ts`, `runtime.ts` | shipped |
| Demo + Chat-Completions-compatible providers | `packages/model.ts` | shipped |
| Browser-native half-duplex voice (recognition + synthesis) | `apps/extension/voice.ts` | shipped |
| Verification | `npm run check` (tsc + **20** unit/integration tests + build), `npm run test:e2e` (**11** Playwright workflows) | **green** |

**Rule for every workstream below:** the existing unit tests (89 after M3) and 11 e2e workflows must stay
green, and each workstream adds new tests. Never weaken a browser-side check to make a server-side
change pass.

## 1. Non-negotiable invariants (must survive every change)

1. **Two-sided enforcement.** Backend decides *what*; the browser independently re-validates
   *whether now* (mode → policy → grant → epoch → content re-observe → journal). A confused or
   compromised backend must not be able to drive an unauthorized effect. Keep `controller.ts`
   checks and `content.ts` re-checks even after adding server-side auth.
2. **Commands are journaled before dispatch; duplicates never re-execute; unknown outcomes pause,
   never blind-retry.**
3. **Evidence-based completion only** (quote present in current observation). A click succeeding is
   not completion.
4. **Secrets never leave the device**: password/hidden/OTP/card excluded from observations; cookies
   never exported; provider keys server-side only; file bytes not sent to the model.
5. **Local Stop works without a backend round-trip** and revokes acceptance within the stated budget.
6. **Prompt-injection resistance**: page text is untrusted data, never instructions; it cannot expand
   scope or change the task.

---

## 2. Workstreams

Each item: **Today → Target → Spec (files) → Contracts → Migration → Acceptance (tests) → DoD.**

### R1 — Storage: SQLite → PostgreSQL (behind a store interface)

- **Today:** `apps/api/store.ts` uses `node:sqlite` with a JSON `tasks.body` blob + `events` table;
  `Runtime` and `server.ts` call `store.get/list/commit/events/recover`.
- **Target:** PostgreSQL as system of record; keep a SQLite adapter for local dev/tests. Model tasks,
  events, commands, authorizations, leases, bindings, files as **normalized tables**, not JSON blobs.
- **Spec:** introduce `apps/api/store/types.ts` (`interface TaskStore`), `store/sqlite.ts` (extracted
  from current `store.ts`), `store/postgres.ts` (new, `pg`). Add `DATABASE_URL`; select in `main.ts`.
- **Contracts:** add `schemaVersion` to persisted task/event rows; migration runner `db/migrations/`.
- **Migration:** dual-write or read-through behind a flag; **parity test** asserting the SQLite and
  Postgres adapters produce identical task/event sequences for the same RPC script.
- **Acceptance:** existing `store`/`runtime` tests pass against **both** adapters (parameterize).
  Add: concurrent commit atomicity, event sequence monotonicity, recovery re-pauses nonterminal tasks.
- **DoD:** `npm run check` green with `DATABASE_URL` unset (SQLite) and set (Postgres); migration +
  rollback scripts committed.

### R2 — Durable workers: single process → API + worker split with leases

- **Today:** `Runtime.step()` runs in-process via `setTimeout(..., 0)` (`runtime.ts:201`); one backend
  process does HTTP + loop.
- **Target:** API process handles transport/auth; **worker** process(es) run the loop off a durable
  job table with **renewable leases** so a crashed worker releases the task. Transactional **outbox**
  publishes events reliably.
- **Spec:** new `apps/worker/main.ts` reusing `packages/*`; move the loop out of `runtime.ts` into
  `packages/runtime/` shared by both. Jobs table + `lease_token`/`lease_expires_at`. Outbox drained by
  a poller or LISTEN/NOTIFY.
- **Contracts:** add `leaseId` to `Command` and a `lease` record; idempotency keys on create/control/authorize.
- **Migration:** run API+worker against the same DB; feature-flag "in-process" vs "queued".
- **Acceptance:** add tests: worker crash mid-lease → task reclaimed by another worker, no double
  dispatch (journal + lease); outbox replay delivers each event exactly once to a client cursor;
  idempotent `create` returns the same task for a repeated key.
- **DoD:** two `npm start`-style processes (API, worker) drive a task end-to-end in the e2e harness.

### R3 — Identity & multi-tenant isolation

- **Today:** one shared operator token + `deviceId` partitioning; explicitly **not** multi-user
  (`README` §Persistence).
- **Target:** user accounts, per-device credentials, revocation, and **tenant scoping on every query**.
- **Spec:** `apps/api/auth/*` (session/device token issue + verify, rotation, revocation). Add
  `ownerId`/`tenantId` to every record; every `TaskStore` method takes a scope; reject cross-owner
  access at the store layer, not just the handler.
- **Contracts:** `DeviceCredential { tokenId, deviceId, ownerId, scopes[], issuedAt, expiresAt?, revokedAt? }`;
  WS `auth` message carries a device token, not the shared secret.
- **Acceptance:** add the target's scenario 12 as a test: **user A cannot read user B's tasks, events,
  files, or command stream** (API + WS + store-level). Add revocation-takes-effect-on-next-message test.
- **DoD:** loopback shared-token path retained as `singleOwner=true` for dev; multi-user path gated
  behind real authn for any hosted deployment.

### R4 — Voice: half-duplex → provider streaming, offscreen, full-duplex interruption

- **Today:** `apps/extension/voice.ts` uses Web Speech in the visible panel; recognition pauses while
  speaking (half-duplex); final transcripts enter the runtime.
- **Target:** provider-backed streaming STT/TTS (or speech-to-speech) via an **offscreen document**,
  reliable barge-in, and **voice approvals** for effects.
- **Spec:** new `apps/extension/audio/` offscreen page + a `SpeechAdapter` interface
  (`createSession, input, output, partial, final, interrupt, close`). Backend issues **short-lived**
  provider credentials (never ship a long-lived key). Keep task progress in the runtime, outside the
  speech session.
- **Contracts:** `VoiceSession { id, taskId, transport, credentialRef, expiresAt }`; reuse existing
  authorization flow for voice approvals (a spoken approval must map to a real grant record).
- **Acceptance:** add tests: "stop talking" cancels playback < 200 ms; barge-in interrupts TTS without
  treating the assistant's own output as a command; a spoken "submit" produces a **single-use grant**
  identical to the button path; mic denial / panel close / device change handled.
- **DoD:** a supported workflow completes hands-free after setup; existing half-duplex path remains
  as fallback when no provider is configured.

### R5 — Website coverage: top document → frames, shadow DOM, vision, CDP

- **Today:** `content.ts` observes/executes only the **top document** (`frameId: 0`), standard controls.
- **Target:** cross-frame + shadow-DOM observation, optional **screenshots/vision**, optional
  **debugger/CDP** adapter, custom-widget adapters, and a **real-site evaluation harness**.
- **Spec:** extend `content.ts` to per-frame injection with `frameId` in every ref; add
  `apps/extension/adapters/debugger.ts` (Chrome `debugger` API, behind an explicit permission +
  visible warning) and `apps/extension/adapters/vision.ts` (screenshot + coordinate binding to
  viewport, re-observe after scroll). Capability flags drive tool selection order: DOM → CDP →
  site-specific → manual handoff.
- **Contracts:** add `frameId` + `viewport` + `capabilities[]` to `Snapshot`; add `boundingBox?` to
  `Element`; add tools `pressKey`, `manageTab`, `askUser` to the `Action` union (see §3). Never execute
  in the top frame when the target frame is unavailable — report + hand off.
- **Acceptance:** add e2e fixtures with nested cross-origin frames, shadow-root controls, a
  dynamically created file input, and a custom widget; assert correct targeting or an explicit
  unsupported-control handoff. Debugger detach mid-task → dependent actions stop, capability updated.
- **DoD:** documented supported browser versions, permission tradeoffs, and a maintained permitted-site
  eval set (do **not** advertise general coverage until measured).

### R6 — Autonomy: reviewed one-offs → standing-effect scopes

- **Today:** uploads and most clicks require a per-action grant (`policy.ts`).
- **Target:** explicit **standing-effect scopes** so a sufficiently clear task authorizes routine
  repeats without prompting every step, while irreversible effects stay gated.
- **Spec:** `packages/policy.ts` gains `evaluateScope(task, standingScopes, action)` returning
  allow/confirm/deny against declared scopes (e.g. `fill:origin`, `upload:destination`, `submit:once`).
  Panel UI to show and revoke active scopes.
- **Acceptance:** add tests: a standing `submit:once` scope authorizes exactly one submission and
  blocks a second; a destination change invalidates an upload scope; page text cannot mint a scope.
- **DoD:** guide/assist/delegate semantics unchanged; delegation broadens only within declared scopes.

### R7 — File discovery: user-picked bytes → native companion

- **Today:** files are user-selected, ≤10 / ≤5 MB, bytes in worker memory, hash-verified before
  transfer (`background.ts`, `content.ts` upload path).
- **Target:** optional **desktop companion** resolving voice requests against **permission-scoped
  folders** with resumable references, authenticated via **native messaging**.
- **Spec:** new `apps/companion/` (native messaging host) exposing a **bounded** file API
  (`list(scope), stat(ref), openStream(ref)`). The extension never gains control of arbitrary browser
  sessions merely because the companion is installed.
- **Acceptance:** add tests: out-of-scope path denied; a large file streams in chunks with resumable
  offset; content hash still binds the grant to the exact bytes.
- **DoD:** companion is strictly optional; the in-panel picker path stays the default.

### R8 — Observability, retention & deletion APIs

- **Today:** durable `tasks`/`events` + structured outcomes; no dashboards, tracing, or deletion API.
- **Target:** tracing (session/task/step/command/model-call ids), structured logs with redaction,
  metrics (verified completion, unintended effects, unknown outcomes, takeover rate, cost/task),
  and **retention/deletion endpoints**.
- **Spec:** `apps/api/observability/*`; OpenTelemetry spans around the loop; `DELETE /v1/tasks/:id`,
  `DELETE /v1/sessions/:id`, and a retention sweeper. Redact field values, transcripts, URLs, filenames.
- **Acceptance:** add tests: a delete removes task + events + artifacts for the owner (tenant-scoped);
  logs contain no secret field values (assert redaction); a disable switch halts new task creation.
- **DoD:** a working operational view + a global task-disable switch (release gate).

### R9 — Deployment & packaging

- **Today:** loopback dev server + unpacked extension.
- **Target:** hosted API/worker with **TLS**, managed secrets, containerized deploys, and extension
  **store packaging + review**.
- **Spec:** `infra/` (Dockerfiles, migrations, secret refs), `README` ops section, signed extension
  build. Keep `EXTENSION_IDS` allowlist enforcement for hosted origins.
- **Acceptance:** a staging deploy passes the full e2e suite against the hosted backend; no long-lived
  key in the bundle.
- **DoD:** documented, reproducible deploy + rollback.

---

## 3. Consolidated contract additions (extend `packages/contracts.ts`)

Additive only; bump `schemaVersion`. Existing `Task/Command/Snapshot/Element/Action/Decision` keep
their fields — new fields are optional so the MVP path still validates.

```typescript
// packages/contracts.ts (additions)
export const SchemaVersion = 2 as const;

// Observation: frame + viewport + capability negotiation (R5)
export const SnapshotSchema = z.object({
  /* ...existing fields unchanged... */
  frameId: z.number().int().default(0),
  viewport: z.object({ w: z.number(), h: z.number(), dpr: z.number() }).optional(),
  capabilities: z.array(z.enum(['dom','cdp','vision','shadow'])).default(['dom']),
  screenshotRef: z.string().optional(),          // artifact id, only when permitted/useful
});

export const ElementSchema = z.object({
  /* ...existing fields unchanged... */
  frameId: z.number().int().default(0),
  boundingBox: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
});

// Tools: add pressKey / manageTab / askUser to the discriminated union (R5, R6)
z.object({ tool: z.literal('pressKey'), ...target, key: z.string().max(32) }),
z.object({ tool: z.literal('manageTab'), op: z.enum(['open','activate','bind','close']), tabId: z.number().int().optional() }),
z.object({ tool: z.literal('askUser'), question: z.string().max(3000), responseSchema: z.unknown() }),
// every action that targets a node carries optional frameId for cross-frame routing

// Command envelope: add frameId + leaseId + schemaVersion (R2)
export const CommandSchema = CommandSchemaBase.extend({
  schemaVersion: z.literal(SchemaVersion).default(SchemaVersion),
  frameId: z.number().int().default(0),
  leaseId: z.string().optional(),
});

// Identity & scoping (R3, R6)
export const DeviceCredentialSchema = z.object({
  tokenId: z.string(), deviceId: z.string(), ownerId: z.string(),
  scopes: z.array(z.string()), issuedAt: z.number(), expiresAt: z.number().nullable(), revokedAt: z.number().nullable(),
});
export const StandingScopeSchema = z.object({
  kind: z.enum(['fill','upload','click','submit','navigate']),
  origin: z.string(),                       // destination-bound, never "*"
  limit: z.enum(['once','perTask','persistent']),
  used: z.number().int().nonnegative().default(0),
});

// Voice (R4)
export const VoiceSessionSchema = z.object({
  id: z.string(), taskId: z.string(),
  transport: z.enum(['webspeech','provider-stream','webrtc']),
  credentialRef: z.string(), expiresAt: z.number(),
});
```

## 4. PostgreSQL schema (target for R1–R3)

```sql
CREATE TABLE users(id text PRIMARY KEY, created_at timestamptz DEFAULT now());
CREATE TABLE devices(id text PRIMARY KEY, owner_id text NOT NULL REFERENCES users(id),
  revoked_at timestamptz);
CREATE TABLE device_tokens(id text PRIMARY KEY, device_id text NOT NULL REFERENCES devices(id),
  hash text NOT NULL, scopes jsonb NOT NULL, expires_at timestamptz, revoked_at timestamptz);

CREATE TABLE sessions(id text PRIMARY KEY, owner_id text NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE messages(id text PRIMARY KEY, session_id text NOT NULL REFERENCES sessions(id),
  owner_id text NOT NULL, role text NOT NULL, modality text NOT NULL, body jsonb NOT NULL,
  seq bigint NOT NULL, created_at timestamptz DEFAULT now(),
  UNIQUE(session_id, seq));

CREATE TABLE tasks(id text PRIMARY KEY, owner_id text NOT NULL, device_id text NOT NULL,
  goal text NOT NULL, mode text NOT NULL, status text NOT NULL, reason text,
  version int NOT NULL DEFAULT 0, steps int NOT NULL DEFAULT 0,
  snapshot jsonb NOT NULL, files jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE INDEX ON tasks(owner_id, status);

CREATE TABLE tab_bindings(task_id text PRIMARY KEY REFERENCES tasks(id),
  browser_session_id text NOT NULL, tab_id int NOT NULL, frame_id int NOT NULL,
  document_id text NOT NULL, origin text NOT NULL);

CREATE TABLE leases(id text PRIMARY KEY, task_id text NOT NULL REFERENCES tasks(id),
  worker_id text, control_version int NOT NULL, expires_at timestamptz NOT NULL);

CREATE TABLE commands(id text PRIMARY KEY, task_id text NOT NULL REFERENCES tasks(id),
  owner_id text NOT NULL, args jsonb NOT NULL, status text NOT NULL DEFAULT 'PENDING',
  result jsonb, evidence jsonb, created_at timestamptz DEFAULT now());  -- id is the journal key

CREATE TABLE authorizations(id text PRIMARY KEY, task_id text NOT NULL, fingerprint text NOT NULL,
  destination text NOT NULL, file_hashes jsonb, expires_at timestamptz NOT NULL,
  consumed_at timestamptz);

CREATE TABLE file_references(id text PRIMARY KEY, owner_id text NOT NULL, task_id text NOT NULL,
  name text, mime text, size bigint, hash text NOT NULL, scope text, available boolean DEFAULT true);

CREATE TABLE events(id bigserial PRIMARY KEY, session_id text NOT NULL, task_id text,
  seq bigint NOT NULL, type text NOT NULL, payload jsonb NOT NULL, created_at timestamptz DEFAULT now(),
  UNIQUE(session_id, seq));

-- Transactional outbox (R2): written in the same tx as events, drained by a publisher
CREATE TABLE outbox(id bigserial PRIMARY KEY, event_id bigint NOT NULL REFERENCES events(id),
  published_at timestamptz);

CREATE TABLE artifacts(id text PRIMARY KEY, owner_id text NOT NULL, task_id text,
  storage_ref text NOT NULL, classification text, retention_until timestamptz);
```

---

## 5. Milestone build order

```
M1  Contracts & schemaVersion (R1/R2/R3/R5 groundwork)        ── no behavior change, additive + tests
     └─ M2  PostgreSQL store adapter + dual-store parity (R1)
          └─ M3  API/worker split + leases + outbox + idempotency (R2)
               └─ M4  Identity, device tokens, tenant scoping, revocation (R3)
                    └─ M9  TLS, secrets, containers, store packaging (R9)
M1 ─ M5  Voice provider-streaming + offscreen + barge-in + voice approvals (R4)   [parallel after M1]
M1 ─ M6  Frames + shadow DOM + vision + CDP adapter + eval harness (R5)           [parallel after M1]
M3 ─ M7  Standing-effect scopes + policy engine (R6)
M4 ─ M8  Native file companion (R7)
M3 ─ M10 Observability, tracing, metrics, retention/deletion APIs (R8)
```

- **Critical path:** M1 → M2 → M3 → M4 → M9.
- **Safe to parallelize after M1:** M5, M6 (extension-side), M7, M8, M10.
- Ship each milestone behind a flag; keep the MVP (SQLite + single owner + loopback) runnable so the
  20+11 baseline suite is a permanent regression net.

## 6. Testing strategy (keep it green)

- Extend, never replace. Add to `tests/` (unit/integration) and `tests/e2e/browser.spec.ts` (Playwright).
- **Dual-store parity** test (R1): same RPC script → identical task/event sequence on SQLite and Postgres.
- **Lease/crash** test (R2): kill a worker mid-lease → reclaimed, no double dispatch.
- **Tenant isolation** test (R3): target scenario 12 passes at API, WS, and store layers.
- **Voice** tests (R4): interruption latency budgets; spoken approval == button grant.
- **Coverage** fixtures (R5): nested cross-origin frames, shadow-root control, dynamic file input,
  custom widget, debugger-detach.
- **Scope** tests (R6): `submit:once` allows one, blocks the second; destination change revokes upload.
- **Retention** tests (R8): delete removes owner-scoped data; logs redact secrets; disable switch halts.
- Gate: `npm run check && npm run test:e2e` must be green for the milestone's config (both
  `DATABASE_URL` unset and set where applicable).

## 7. Explicitly stubbed / out of scope here (carry forward honestly)

- **Live model quality** and **real microphone capture** remain unvalidated without provider
  credentials — the compatible-provider test uses a local HTTP fixture; the voice test injects events.
- **General website automation** is still not guaranteed; coverage expands only against the
  permitted eval set, and iframe/shadow/vision/CDP are gated by measured results.
- **Exactly-once external effects** are impossible to prove against arbitrary sites; unknown outcomes
  stay explicit (no blind resubmission) — preserve this in state and UI.
- The **native companion** and **hosted deployment** are optional add-ons; the local single-owner MVP
  must keep working.

## 8. Ticket breakdown

| ID | Deliverable | Milestone | Depends on |
| --- | --- | --- | --- |
| B01 | Add `schemaVersion` + optional frame/viewport/capability fields; keep MVP green — **done 2026-12-17** | M1 | — |
| B02 | `TaskStore` interface + extract SQLite adapter — **done 2026-12-17** | M1 | B01 |
| B03 | Postgres adapter + migrations + dual-store parity test — **done 2026-12-18** | M2 | B02 |
| B04 | Split API/worker; shared `packages/runtime`; job + lease tables — **done 2026-12-18** | M3 | B03 |
| B05 | Transactional outbox + event replay by cursor + idempotency keys — **done 2026-12-18** | M3 | B04 |
| B06 | Users/devices/tokens, revocation, tenant scoping at store layer | M4 | B04 |
| B07 | TLS, secret management, Dockerfiles, extension store packaging | M9 | B06 |
| B08 | `SpeechAdapter` + offscreen document + provider STT/TTS + barge-in + voice grants | M5 | B01 |
| B09 | Per-frame content script + shadow DOM + vision + CDP adapter + eval harness | M6 | B01 |
| B10 | Standing-effect scopes + policy evaluation + panel scope UI | M7 | B05 |
| B11 | Native messaging companion + permission-scoped bounded file API | M8 | B06 |
| B12 | Tracing/metrics/dashboards + retention & deletion APIs + disable switch | M10 | B05 |

## 9. References
- Target design & rationale: [`implementation-handoff.md`](./implementation-handoff.md)
- Current verification & gap table: [`implementation-status.md`](./implementation-status.md), [`test-report.md`](./test-report.md)
- Code anchors: `packages/contracts.ts`, `packages/policy.ts`, `packages/controller.ts`,
  `packages/model.ts`, `apps/api/{server,runtime,store,main}.ts`,
  `apps/extension/{background,content,voice,panel}.tsx?`, `apps/fixture/index.html`.
- Chrome: Side Panel, content scripts, service-worker lifecycle, Offscreen, Debugger, native messaging;
  MDN WebRTC & file input; Playwright file uploads.
