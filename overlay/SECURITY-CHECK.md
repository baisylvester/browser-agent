# Pre-ship security check — 2026-12-19
Stack: Node WebSocket server (`ws`, tsx) calling the Anthropic API; WXT Chrome extension as the only client; no database; shared access token (`AGENT_TOKEN`); Google Cloud Run (Docker, Secret Manager).
Scope: the overlay server about to be deployed (`server/`, `Dockerfile`, `deploy-cloud-run.ps1`) and the extension code that talks to it.

| # | Check | Result | Notes |
|---|-------|--------|-------|
| 1 | API keys hidden | pass | `git grep` over `overlay/` found no hard-coded keys; the only match is the `sk-ant-` prefix check in `deploy-cloud-run.ps1:35`. `.env` is gitignored (`.gitignore:4`) and excluded from the image (`.dockerignore`). The Anthropic key and access token reach Cloud Run only through Secret Manager. The extension holds only the access token, in `chrome.storage.local`. |
| 2 | Admin routes protected | pass | The server has no HTTP routes: one WebSocket endpoint, gated by origin and token (`server/src/app.ts`). `server/src/stt.check.ts` is a local check script, never started by the image's `CMD`. |
| 3 | Proper authentication | pass | One shared token of 32+ characters, sent as a WebSocket subprotocol and compared in constant time (sha256 + `timingSafeEqual`). The server refuses to listen beyond loopback without it. No passwords or user accounts exist. Limit: the token does not expire; rotate it by replacing the `agent-token` secret. |
| 4 | Users see only their own data | pass | Each connection gets its own `Session`; nothing is shared or stored between connections, and no request names another session. |
| 5 | Database locked down | n/a | No database. |
| 6 | Rate limiting | fixed | Every message can start paid AI calls. Added: at most 20 open connections (close code 1013), messages of at most 4 MB (`maxPayload`, close 1009), user messages of at most 20,000 characters, at most 2 voice transcriptions in flight per connection. One task already ran at a time per connection, with at most 40 steps. Cloud Run `--max-instances 2` caps the total. |
| 7 | Every input validated | pass | Messages are parsed as JSON; invalid ones get an error. Attachments go through `validateFile` (count, size, type); filenames are passed to the model as data. Added a type and length check on user text and voice data. Tool results from the extension are truncated to 30,000 characters. |
| 8 | Git history clean | pass | `git log -p --all` searched for `sk-ant-`, `sk_live`, `AKIA`, `ghp_`, `xox`, private-key headers: no hits. Only `.env.example` files were ever added; no `.env`, key or credential files. gitleaks/trufflehog are not installed, so this was a pattern search. |
| 9 | Risky dependencies | pass | Updated 2026-12-23. `npm audit --omit=dev`: 0 vulnerabilities, so the server and its image are clean. The full audit reports 5 high findings in the build tool chain (`wxt` > `linkedom` > `htmlparser2` > `domutils`: slow or crashing on hostile documents), with no fix available. They run only when building the extension from this source. Lockfile committed; the image installs with `npm ci`. |
| 10 | Full audit | pass | Cloud Run serves HTTPS/WSS only. No HTML is served, so CSP and frame headers do not apply. The origin check refuses websites except exact origins listed in `ALLOWED_ORIGINS`, which is empty by default (added 2026-12-23); any script on a listed site can start paid calls. `allowAnyOrigin` is off by default. Errors sent to the client are short messages from `providerErrorMessage`, without stack traces; logs carry no tokens. Fixed in this pass: an oversized message threw an unhandled socket error that would have crashed the server process. The image runs as user `node`. No payments or webhooks. |

## Must fix before shipping
Nothing in checks 1–8 is still failing.

## Fixed in this pass
- `server/src/app.ts`: 4 MB message limit, 20-connection cap, and a socket `error` handler so a bad client cannot crash the server.
- `server/src/session.ts`: 20,000-character limit on user messages; at most 2 voice transcriptions in flight per connection.
- Tests: `test/transport.test.ts` (connection cap and message size), `test/session.test.ts` (overlong message refused before any model call). 37/37 pass.

## User action needed
- Set a monthly spending limit for the Anthropic key in the Anthropic Console, and a budget alert in Google Cloud Billing.
- Treat the access token like a password: anyone with it can run tasks on your bill. If it leaks, replace the `agent-token` secret and redeploy.
- No keys need rotating: none were found in code or history.

## Not checked, and why
- No professional penetration test. This is a practical pass.
- The Cloud Run service itself: it is not deployed yet, so its live settings (secrets, max instances, ingress) were not inspected.
- The root side-panel app (`../`): it is not part of this deployment.
- The agent's behaviour on hostile web pages (prompt injection through page text) is outside this checklist. Its existing guard is that irreversible actions need your approval in the overlay.
