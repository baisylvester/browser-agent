# Translucent overlay verification

## 2026-12-23: voice, embedding and diagnostics

Added: one mic button that keeps voice on across replies, reloads and new chats; voice detection that hears quiet speakers over steady noise; optional local Whisper speech-to-text; an embeddable build for your own site with an `ALLOWED_ORIGINS` allow-list; a clear out-of-credits message; and a doctor check that sends a real request.

Checked on Windows with Node.js 26.13.0:

- Type checks, server checks and voice checks: passed.
- `npm run test:integration`: all 39 tests passed.
- `npm run test:embed-voice`: passed in Chromium under a strict page CSP, with a simulated microphone and stand-in speech and model services.
- `npm run test:overlay`: passed with the production extension and live Claude Sonnet 5.5, in headless Chromium. The first run failed because the test clicked the Stop button's old position, which moved when the hands-free button was removed; the click was corrected and the whole test rerun.
- Local Whisper (`stt/server.py`): transcribed one synthesized English sentence exactly.
- Root side-panel application, unchanged: type checks, build and 66 tests passed; 33 PostgreSQL tests skipped without a database. Its browser tests were not rerun.
- `npm audit --omit=dev`: 0 vulnerabilities. The full audit reports 5 high findings in the extension build tools, with no fix available; see [the security check](../overlay/SECURITY-CHECK.md).

Phone support was added the same day and checked on an Android 16 phone in Chrome, with the overlay embedded in a test site and live Claude: a multi-step task, Stop, rejecting an approval, reconnecting after a dropped connection, and voice using a recorded sentence with the reply spoken by the phone. `npm run test:embed-voice` now also checks the phone layout. iPhone and app webviews were not tested.

Not checked: a real microphone and speakers, talking over the agent, the native toolbar button and shortcuts, the Windows launcher, and cloud deployment.

## 2026-12-18: first release

Verified on 2026-12-18 from the public-repository release checkout.

The standalone application is in `overlay/`. Run its npm commands from that directory. Its extension and local server are separate from the root side-panel application.

## Overlay results

- Fresh `npm ci`: completed, audit reported zero vulnerabilities.
- `npm run typecheck`: passed for server and extension.
- `npm run check -w server`: confirmation policy and speech-to-text request checks passed.
- `npm run check -w extension`: voice lifecycle checks passed.
- `npm run test:integration`: all 30 tests passed.
- `npm run build`: production Chrome MV3 extension built successfully.
- `npm run test:overlay`: passed with the production extension, real Chrome storage and messaging, and the running local server connected to live Claude Sonnet 5.5. The final public-checkout run used headless Chromium; earlier verification also passed in headed Chromium.

The browser acceptance test confirmed the page acceptance code, exact full-name and email values, no form submissions, retract/reopen, dragging, Hide, Stop, and a usable composer after resizing. It reported no page errors. The resize fix clamps the complete panel to the viewport and limits its width on small windows.

Native toolbar/keyboard activation, live speech recognition, microphone capture, and acoustic interruption still need manual verification. The automated profile registers the shortcut without assigning a native key combination. Integration voice checks use controlled inputs.

## Existing side-panel application

The root application remains available. Its activation fixes add Anthropic structured responses and an optional workspace header, retain local decision validation, and add an opt-in live screenshot workflow.

Root TypeScript validation, 66 unit/integration tests, all 12 Chromium end-to-end workflows and the extension build passed. The 33 PostgreSQL tests require `TEST_DATABASE_URL` and were skipped. Existing asynchronous database-close messages occur during test teardown despite all tests passing. Formatting checks passed after normalizing Windows checkout line endings locally.

The overlay supports DOM page tools. Screenshot vision belongs to the separate root side-panel application.
