// Voice in the in-page overlay: real Chromium with a simulated microphone, under a strict page CSP.
// The speech-to-text service and the model are local stand-ins, so it costs nothing: npm run test:embed-voice
import { chromium, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeWav } from '../extension/lib/voice/audio.ts';
import { createAgentServer } from '../server/src/app.ts';

const dir = mkdtempSync(join(tmpdir(), 'embed-voice-'));
const bundle = join(dir, 'browser-agent.js');
execFileSync(process.execPath, [resolve('extension/build-embed.mjs'), bundle]);

// 1 s silence, 1.5 s voice-like buzz, 2.5 s silence; Chromium loops it as the microphone.
const rate = 16_000;
const wav = join(dir, 'mic.wav');
writeFileSync(wav, encodeWav(Float32Array.from({ length: rate * 5 }, (_, i) => {
  const t = i / rate;
  if (t < 1 || t > 2.5) return 0;
  const pitch = 140 + 30 * Math.sin(t * 9);
  let v = 0;
  for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * pitch * h * t) / h;
  return 0.35 * v * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t));
}), rate));

const silent = join(dir, 'silent.wav');
writeFileSync(silent, encodeWav(new Float32Array(rate * 5), rate));

const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
let audio;
let heard = 'How many offices are listed?';
const stt = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  audio = Buffer.concat(chunks).toString('latin1');
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ text: heard }));
});
process.env.STT_BASE_URL = `http://127.0.0.1:${await listen(stt)}/v1`;

const asked = [];
const model = { create: async (request) => {
  asked.push(JSON.stringify(request.messages));
  return { content: [{ type: 'text', text: 'There are three offices.' }], stop_reason: 'end_turn' };
} };
let agentPort;
const site = createServer((req, res) => {
  const js = req.url === '/browser-agent.js';
  res.setHeader('content-type', js ? 'text/javascript' : 'text/html');
  res.setHeader('content-security-policy', `default-src 'self'; style-src 'self'; connect-src 'self' ws://localhost:${agentPort}; frame-ancestors 'none'`);
  res.end(js ? readFileSync(bundle) : '<!doctype html><meta name="viewport" content="width=device-width"><title>Offices</title><h1>Offices</h1>' + (req.url === '/wide' ? '<table width="600"><tr><td>Wide</table>' : '') + '<script type="module" src="/browser-agent.js"></script>');
});
const origin = `http://localhost:${await listen(site)}`;
const agent = createAgentServer({ port: 0, model, origins: [origin] });
await once(agent, 'listening');
agentPort = agent.address().port;

async function open(launchArgs, mic = wav, device = {}) {
  const browser = await chromium.launch({ channel: 'chromium', args: ['--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}`, ...launchArgs] });
  const page = await browser.newPage(device);
  await page.addInitScript((url) => {
    // Let the test see into the overlay, and record speech instead of playing it.
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (o) { return attach.call(this, { ...o, mode: 'open' }); };
    window.spoken = [];
    speechSynthesis.speak = (u) => { window.spoken.push(u.text); setTimeout(() => u.onend?.(), 50); };
    localStorage.setItem('browserAgent.serverUrl', JSON.stringify(url));
    localStorage.setItem('browserAgent.overlayPrefs', JSON.stringify({ visible: true, collapsed: false }));
  }, `ws://localhost:${agentPort}`);
  page.on('pageerror', (e) => { throw e; });
  await page.goto(origin);
  await expect(page.getByText('ready')).toBeVisible();
  return { browser, page };
}

try {
  const phone = await open([], silent, { viewport: { width: 360, height: 640 }, isMobile: true, hasTouch: true });
  // A page wider than the screen moves position:fixed elements out of view unless they follow the visible area.
  await phone.page.goto(`${origin}/wide`);
  const onScreen = (selector) => expect.poll(() => phone.page.evaluate((s) => {
    const el = document.querySelector('browser-agent-ui').shadowRoot.querySelector(s);
    const r = el?.getBoundingClientRect(), v = visualViewport;
    return Boolean(r) && r.left >= v.offsetLeft && r.top >= v.offsetTop && r.right <= v.offsetLeft + v.width && r.bottom <= v.offsetTop + v.height && getComputedStyle(el).opacity === '1';
  }, selector)).toBe(true);
  await onScreen('.panel');
  await expect(phone.page.getByLabel('Hide chat')).toHaveCount(0); // nothing could bring it back
  await phone.page.getByLabel('Retract chat').tap();
  await onScreen('.orb');
  console.log('phone: panel and button stay on screen on a wide page');
  await phone.browser.close();

  const { browser, page } = await open(['--use-fake-ui-for-media-stream']);
  await page.getByLabel('Turn on voice').click();
  await expect(page.getByText('How many offices are listed?')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('There are three offices.')).toBeVisible();
  expect(audio).toMatch(/RIFF[\s\S]{4}WAVE/);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain('How many offices are listed?');
  expect(await page.evaluate(() => window.spoken)).toEqual(['There are three offices.']);
  await expect(page.getByLabel('Turn off voice')).toHaveAttribute('aria-pressed', 'true'); // still on after an instruction
  await expect(page.getByLabel('Turn off voice')).toHaveClass(/ on /);
  console.log('mic button: transcript sent, reply shown and spoken, still on');
  await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3); // keeps listening
  await page.reload();
  await expect(page.getByLabel('Turn off voice')).toBeVisible();
  const before = asked.length;
  await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(before); // hears again without a click
  await page.getByLabel('New chat').click();
  await expect(page.getByLabel('Turn off voice')).toBeVisible();
  await page.getByLabel('Turn off voice').click();
  await expect(page.getByLabel('Turn on voice')).toBeVisible();
  await page.reload();
  await expect(page.getByText('ready', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Turn on voice')).toBeVisible();
  console.log('mic button: heard repeated requests, stayed on after reload and new chat, stayed off once switched off');
  await browser.close();

  const slow = await open(['--use-fake-ui-for-media-stream']);
  await slow.page.evaluate(() => {
    const devices = navigator.mediaDevices, get = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (c) => { await new Promise((r) => setTimeout(r, 9000)); return get(c); };
  });
  await slow.page.getByLabel('Turn on voice').click();
  await expect(slow.page.getByText(/choose Allow if asked/)).toBeVisible();
  await expect(slow.page.getByText('How many offices are listed?')).toBeVisible({ timeout: 20_000 });
  console.log('slow answer to the permission prompt: still heard');
  await slow.browser.close();

  const faint = await open(['--use-fake-ui-for-media-stream'], silent);
  for (const [text, shown] of [['Open the map', 'Open the map'], ['', /didn't catch any words/]]) {
    heard = text;
    // The extension's Alt+Shift+V shortcut: one request at a time.
    const shortcut = () => faint.page.evaluate(() => (window.port ??= chrome.runtime.connect({ name: 'overlay' })).postMessage({ type: 'voice_tap' }));
    await shortcut();
    await expect(faint.page.getByText(/shortcut again when done/)).toBeVisible();
    await faint.page.waitForTimeout(1000);
    await shortcut();
    await expect(faint.page.getByText(shown)).toBeVisible();
    await expect(faint.page.getByText('ready', { exact: true })).toBeVisible();
  }
  console.log('shortcut pressed when done: sent although no speech was detected; no words is explained');
  await faint.browser.close();

  const denied = await open(['--deny-permission-prompts']);
  await denied.page.getByLabel('Turn on voice').click();
  await expect(denied.page.getByText(/Microphone error: access is blocked/)).toBeVisible();
  expect(denied.browser.contexts()[0].pages()).toHaveLength(1); // no stray tab
  console.log('blocked microphone: explained in the chat');

  await denied.page.getByPlaceholder('Ask or give a task…').fill('Count the offices');
  await denied.page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(denied.page.getByText('There are three offices.')).toBeVisible();
  await expect(denied.page.getByLabel('Turn off voice')).toBeVisible();
  heard = 'How many offices are listed?';
  await denied.page.context().grantPermissions(['microphone'], { origin });
  await expect(denied.page.getByText('How many offices are listed?')).toBeVisible({ timeout: 20_000 });
  console.log('mic button with a blocked microphone: stays on after an instruction, listens once allowed');
  await denied.browser.close();
} finally {
  agent.close(); agent.clients.forEach((c) => c.terminate()); site.close(); stt.close();
  site.closeAllConnections(); stt.closeAllConnections();
}
