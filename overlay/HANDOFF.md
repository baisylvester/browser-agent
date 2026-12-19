# Handoff: deploying the browser-agent overlay server for free

Written 2026-12-19. Free-tier limits change; check the linked pricing pages before relying on them.

## What gets deployed

Only the **overlay server** (`overlay/server`): a Node WebSocket server that runs the Claude agent loop. The Chrome extension (`overlay/extension`) stays on your computer and connects to it. Nothing else is hosted: no database, no website.

```
Chrome extension (your PC) --wss + access token--> overlay server (Render or Cloud Run) --> Anthropic API
```

## The one thing that is not free

**Claude API calls are billed by Anthropic** on every task, wherever the server runs; no host makes them free. Hosting below costs $0. To keep the API bill small:

- Set a monthly spend limit for the key's workspace in the Anthropic Console (platform.claude.com, Settings, Limits).
- Optional: set `ANTHROPIC_MODEL` to a cheaper model. The default is `claude-opus-5-5`; a cheaper model does worse on hard pages. This is your call.
- Running the server on your own PC (`Launch-Browser-Agent.cmd`) is also $0 for hosting and needs no key: it uses your `ant auth login` sign-in. The API calls are still billed.

Voice input needs a speech-to-text service (`STT_*` variables). Neither deploy below sets one, so voice is off in the cloud and costs nothing.

## Option A (recommended): Render free plan

Why: no credit card, and if the free allowance runs out Render **suspends** the service instead of billing you. 750 free instance hours a month covers one service running all month.

Limits to know:
- It sleeps after 15 minutes without traffic; the next connection wakes it in about a minute. The first connection after a pause may fail: wait a minute and press **Reconnect** in the overlay.
- 512 MB RAM and 0.1 CPU. Plenty for this server, which mostly waits on the API.
- Render may restart free services at any time. That drops a running task; start it again.
- Do **not** add a payment method to the Render account if you want "never billed": with one, usage over the free amounts is charged.

### Steps

1. **Commit and push.** Render builds from GitHub, so it needs the latest code on `main` of `bergadosylvester/browser-agent`. Check that `render.yaml` (repo root) and the security fixes in `overlay/server/src` are pushed.
2. **Make an access token** on your PC. It goes to your clipboard and is never shown:
   ```powershell
   $b = [byte[]]::new(36); [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b).TrimEnd('=').Replace('+','-').Replace('/','_') | Set-Clipboard
   ```
   Save it in your password manager: you need it in steps 4 and 6. It must be 32+ characters of letters, digits, `-` and `_`.
3. **Sign up** at render.com with GitHub (as `bergadosylvester`) and allow Render to read the `browser-agent` repository.
4. **Create the Blueprint:** Dashboard, **New**, **Blueprint**, pick `browser-agent`. Render reads `render.yaml` and asks for two values:
   - `ANTHROPIC_API_KEY`: your key from the Anthropic Console (`sk-ant-...`).
   - `AGENT_TOKEN`: the token from step 2.
   Click **Apply**. The first build takes a few minutes.
5. **Find the address:** the service page shows `https://browser-agent-server-xxxx.onrender.com`. The extension uses the same address with `wss://`.
6. **Point the extension at it:** `chrome://extensions`, Browser Agent, **Details**, **Extension options**. Server address `wss://browser-agent-server-xxxx.onrender.com`, access token from step 2. Save, open the overlay on any page, press **Reconnect**.
7. **Test it** (see "Checking it works" below).

Later pushes to `main` redeploy automatically (`autoDeploy: true`).

## Option B: Google Cloud Run free tier

Use this if you already have Google Cloud billing set up. It needs a **billing account with a card**, even though usage inside the free tier costs $0; usage above it is charged.

Free per billing account per month (request-based billing): 2 million requests, 180,000 vCPU-seconds, 360,000 GiB-seconds, 1 GB outbound data from North America. Also free: Cloud Build 2,500 build-minutes, Artifact Registry 0.5 GB, Secret Manager 6 secret versions.

What that means here: **Cloud Run bills every second a WebSocket is open**, and the extension holds one open while an overlay is up. At 1 vCPU that is about **50 connected hours a month** free. `deploy-cloud-run.ps1` is set up to stay inside it:
- region `us-central1` (the free outbound data covers North America only)
- 1 instance at most, scaled to zero when idle
- connections close after 15 minutes; press **Reconnect** to continue
- old images are cleaned up, keeping the newest 2, to stay under 0.5 GB

### Steps

1. Install the Google Cloud CLI (done on this PC: `gcloud` 596.0.1) and run `gcloud init` in a **new** PowerShell window. Sign in and create or choose a project.
2. Link billing to the project: console.cloud.google.com/billing, My projects, the project, Change billing.
3. **Create a budget alert** so a surprise is caught early: Billing, Budgets & alerts, Create budget, amount $1, alerts at 50/90/100%. An alert emails you; it does not stop spending.
4. Deploy from the repo root:
   ```powershell
   powershell -ExecutionPolicy Bypass -File overlay\deploy-cloud-run.ps1 -Project YOUR-PROJECT-ID
   ```
   It asks for your Anthropic key (hidden input), generates the access token and copies it to your clipboard, stores both in Secret Manager, builds, deploys, and prints the `wss://` address.
5. Put the address and token into the extension Options page (as in Render step 6).

## Checking it works

1. Overlay shows **connected** after Reconnect.
2. Wrong token refused: change one character of the token in Options, Reconnect. Expect "Could not connect to ...". Put the right token back.
3. A read-only task: on facebook.com (logged out) ask "Describe what is on this page." Expect a description, no clicks.
4. Watch the bill for a few days: Render dashboard (instance hours, bandwidth) or Google Cloud Billing reports, plus Anthropic Console usage.

## Security notes

- The full pre-deploy check is in `SECURITY-CHECK.md`: nothing open in checks 1–8.
- The access token is the only lock on the server. Anyone who has it can run tasks on your Anthropic bill. If it leaks: make a new one, update it in Render (Environment) or Secret Manager (`agent-token`, then redeploy), and in the extension Options.
- Never commit `.env` files, the API key or the token. `render.yaml` holds names only.
- The server limits 20 connections, 4 MB messages, 20,000-character prompts, and 2 voice requests at once per connection.

## Not done yet

- Nothing has been deployed to Render or Cloud Run; neither path has been run end to end.
- The security fixes (`overlay/server/src/app.ts`, `session.ts`), their tests, `SECURITY-CHECK.md`, `render.yaml`, this file and the Cloud Run script changes are not committed yet.

## Sources

- Render free tier: https://render.com/docs/faq and https://render.com/blog/free-tier
- Google Cloud free tier: https://docs.cloud.google.com/free/docs/free-cloud-features
- Cloud Run pricing: https://cloud.google.com/run/pricing
- Artifact Registry pricing: https://cloud.google.com/artifact-registry/pricing
- Secret Manager pricing: https://cloud.google.com/secret-manager/pricing
