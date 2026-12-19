# Browser Agent (MVP)

An AI agent in a translucent chat overlay on top of the page you are on. It reads the page you're on and acts on it for you: it can click, type, pick options, navigate and attach user-selected documents, and it asks before committing an external action.

```
extension/   Chrome MV3 extension (WXT + React)
  entrypoints/content/    page runtime host + the chat overlay + Esc-to-stop
  entrypoints/background  the hub: server WebSocket, transcript, tool execution
  lib/overlay/            glass chat panel (shadow DOM), retracts to an orb
  lib/page-runtime.ts     page snapshot (interactive elements with refs) and actions
  lib/tools.ts            tool executor: navigate, wait, injection, page settling
  lib/hub.ts              background session shared by every tab
  lib/voice/              voice detection, WAV encoding, spoken commands, TTS + barge-in
  entrypoints/offscreen/  hidden page that owns the microphone
  entrypoints/mic/        one-time microphone permission page
server/      Node WebSocket server running the agent loop (Claude Opus 5.5)
  src/session.ts          observe → act loop, confirmations, stop
  src/tools.ts            tool schemas + confirmation policy
  src/stt.ts              speech-to-text (any OpenAI-compatible endpoint)
shared/protocol.ts        message types shared by both sides
```

## Run it

On Windows, double-click `Launch-Browser-Agent.cmd` in this project. It checks Anthropic authentication and model access before starting the server. Keep the terminal open, then press **Reconnect** in the browser overlay. Run `npm run doctor -w server` separately for diagnostics. A model lookup does not verify generation, browser actions or speech. An `EACCES`/`EPERM` result means the server process cannot make the outbound connection; run it from a Windows terminal with network access.

1. Credentials for the server: copy `server/.env.example` to `server/.env` and set `ANTHROPIC_API_KEY`.
2. Install and start:
   ```
   npm install
   npm run dev:server
   npm run build
   ```
3. In Chrome, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and pick `extension/.output/chrome-mv3`.
4. Open any website and click the Browser Agent toolbar button (or press Alt+Shift+A). Type a task in the chat that appears over the page.

To use a server on another machine, set `AGENT_TOKEN` (32+ characters of letters, digits, `-` or `_`) and `HOST` in its `server/.env`, serve it over `wss://`, then right-click the toolbar button, choose **Options**, and enter the server address and the same token. The extension refuses `ws://` to anything but this computer, so the token never travels in clear text. A refused token shows as a failed connection in the chat.

The server also runs as a container: `docker build -t browser-agent-server overlay` from the repository root, then `docker run -p 8787:8787 -e AGENT_TOKEN=... -e ANTHROPIC_API_KEY=... browser-agent-server`. It listens on all interfaces, so it refuses to start without `AGENT_TOKEN`. Pass secrets from your platform's secret store; the image contains no `.env` file. Put it behind your host's HTTPS so the extension can use `wss://`.

To deploy on Google Cloud Run, install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), run `gcloud init` with a project that has billing enabled, then run `powershell -ExecutionPolicy Bypass -File overlay\deploy-cloud-run.ps1 -Project <project-id>`. It enables the needed services, stores the Anthropic API key (typed into a hidden prompt) and a generated access token in Secret Manager, builds the image with Cloud Build, and prints the `wss://` address for the Options page. The token is copied to your clipboard, not printed. Cloud Run closes each connection after 60 minutes; press Reconnect in the chat when that happens.

For live reload while you work on the extension, use `npm run dev:extension`. It opens its own Chrome window with the extension loaded.

## The overlay

- A frosted-glass chat panel sits on top of the page. It turns more see-through while you look at the page, and solid again when you hover it or type.
- Drag it by its header. **–** retracts it to a small orb in the corner (it pulses while the agent works and turns amber when it needs your approval). **×** hides it, and the toolbar button or Alt+Shift+A brings it back. Position and state carry across tabs.
- It sits in a closed shadow root, so site CSS can't restyle it and the agent's `read_page` never sees it.
- The transcript lives in the background worker, so the chat survives page loads, including the ones the agent triggers. When an approval is needed, the chat opens by itself.

## Voice

Voice is optional. To use it, set up speech-to-text in `server/.env` with any OpenAI-compatible transcription endpoint:

| Service | Settings |
|---|---|
| OpenAI | `STT_API_KEY=sk-...` |
| Groq (fast, cheap) | `STT_BASE_URL=https://api.groq.com/openai/v1`, `STT_API_KEY=...`, `STT_MODEL=whisper-large-v3-turbo` |
| Local Whisper (free, private) | `STT_BASE_URL=http://localhost:8000/v1` for speaches or whisper.cpp server; no key needed |

Replies are read aloud with Chrome's built-in voices (`chrome.tts`), so they need no setup.

- **Tap to talk:** tap the mic next to Send, or press Alt+Shift+V. Speak, and it sends when you pause, or tap again to send right away. Replies to a spoken request are read aloud.
- **Hands-free (handoff):** the waveform button in the header. The agent keeps listening, reads out what it's doing, and you can talk over it to interrupt. Say a new instruction mid-task to redirect it, "stop" to halt it, and "yes" or "no" to answer an approval. "Stop listening" turns hands-free off. While it's on, the retracted orb shows a mic with a ring that moves with your voice.
- **Voice approvals count only as a short, exact reply** ("yes", "go ahead", "no"). The agent's own "say yes or no" prompt, picked up by the mic, can't approve anything.
- **First use:** Chrome asks for microphone access once, in a tab the extension opens, and then it works on every site. The mic is only on while you tap or hands-free is on.
- **Use headphones for hands-free.** Without them, the agent's voice coming out of the speakers can trigger an interruption. While the agent is talking, the mic needs louder speech before it counts, which helps but doesn't fully prevent this.

## Documents

Use **＋** beside the message box to select up to 10 documents, at most 5 MB each, before starting a task. Selected filenames appear above the composer. Ask the agent to attach the selected document to a file input on the website.

File bytes stay in the background hub until transferred directly to the page; the server and model receive only descriptors (id, name, size, MIME type and hash). Every upload needs approval naming the document and website origin. The approval is bound to the current document and page snapshot; changed fields invalidate it. It is consumed before dispatch and is not a final form-submission approval. Some websites transfer bytes immediately after attachment.

Attachments are held in memory and must be selected again after an extension-worker restart. Stop the task before adding or removing documents. Standard file inputs are supported; custom upload widgets, native file-dialog control and unrestricted local folder discovery are not implemented.

## How it works

- The overlay sends your message to the background hub, which forwards it to the server. The server calls Claude with nine browser tools: `read_page`, `navigate`, `click`, `type_text`, `select_option`, `press_key`, `scroll`, `wait` and `upload_file`.
- Each tool call comes back over the socket. The hub runs it in the tab you typed in through the content script and returns the result.
- `read_page` turns the page into a numbered list of interactive elements (`[e12] button "Send"`). The model acts by ref.
- **Confirmation:** a click or key press needs your approval when the model marks it `irreversible`, or when the element's label looks like submit, send, pay, delete or similar. The label check works on its own, so a risky click goes through the approval step even if the model forgets the flag.
- **Safety:** password, card and one-time-code fields are hidden and can't be typed into. Page text is passed to the model as data. Esc on the page or the Stop button cancels at once.
- Stop revokes the local driver and delayed page actions as well as the server loop. Lost action responses are reported as unknown and are never automatically repeated. Enter requires confirmation even if the model omitted its irreversible flag.
- The server listens only on `127.0.0.1` and only accepts `chrome-extension://` origins.

## Checks

```
npm run typecheck
npm run check -w server        # confirmation policy + speech-to-text request
npm run check -w extension     # voice detection, WAV encoding, spoken commands
npm run test:integration       # 30 integration/regression tests, including a real local WebSocket exchange
npm run test:overlay           # real production overlay + live model against a synthetic local form
npm run fixture -w extension   # builds test/fixture.built.html (page runtime) and test/overlay.built.html
                               # (the overlay on a fake chrome API) to try in any browser
```

## Not in the MVP yet

Streaming speech (live partial transcripts), multiple tabs and iframes, trusted input through `chrome.debugger`, a screenshot fallback, and auth beyond localhost.

The integration checks use controlled Chrome, DOM and model substitutes. On 2026-12-18, `npm run test:overlay` passed against the built production extension in headed Chromium with real Chrome storage/ports and live Claude Sonnet 5.5: chat, page reading, exact form filling without submission, retract/reopen, drag, Hide, Stop, and resize recovery. Run the backend first, and install the Playwright Chromium browser with `npx playwright install chromium` if needed. This command makes paid model calls using synthetic test content and saves screenshots under `work/overlay-smoke` (override with `OVERLAY_TEST_OUTPUT_DIR`). Set `OVERLAY_HEADLESS=1` for CI. Native toolbar/shortcut activation, live STT, microphone capture and acoustic interruption still require manual validation.

New chat turns off capture and discards old transcriptions. A newer typed request also invalidates pending older voice results. Approvals restored after a worker restart are marked cancelled; obtain a fresh approval in the current conversation.
