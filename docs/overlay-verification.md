# Translucent overlay verification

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
