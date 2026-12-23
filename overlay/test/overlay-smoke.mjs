import { chromium, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const output = resolve(process.env.OVERLAY_TEST_OUTPUT_DIR || 'work/overlay-smoke');
mkdirSync(output, { recursive: true });
const run = mkdtempSync(join(output, 'run-'));
let submissions = 0;
const fixture = createServer((request, response) => {
  if (request.url?.startsWith('/submit')) submissions++;
  response.setHeader('Content-Type', 'text/html');
  response.end(`<!doctype html><title>Glass overlay acceptance test</title>
    <style>body{margin:45px;font:20px system-ui;background:linear-gradient(135deg,#dbeafe,#f3e8ff);min-height:1000px;color:#172033}form{width:460px;background:#ffffffb0;padding:24px;border-radius:18px}label{display:block;margin:18px 0}input{display:block;width:90%;font:inherit;padding:12px}button{font:inherit;padding:10px}</style>
    <h1>Glass overlay acceptance test</h1><p>Acceptance code: OVERLAY-4729</p>
    <form action="/submit"><label>Full name<input id="name" name="name"></label>
    <label>Email<input id="email" name="email" type="email"></label><button>Submit application</button></form>`);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const errors = [];
const context = await chromium.launchPersistentContext(join(run, 'profile'), {
  channel: 'chromium', headless: process.env.OVERLAY_HEADLESS === '1',
  viewport: { width: 1280, height: 800 },
  args: [
    `--disable-extensions-except=${resolve('extension/.output/chrome-mv3')}`,
    `--load-extension=${resolve('extension/.output/chrome-mv3')}`,
  ],
});
const page = context.pages()[0] ?? await context.newPage();
page.on('pageerror', error => errors.push(error.message));
const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
const state = () => worker.evaluate(async () => (await chrome.storage.session.get('hubState')).hubState);
const prefs = () => worker.evaluate(async () => (await chrome.storage.local.get('overlayPrefs')).overlayPrefs);
try {
  await worker.evaluate(async () => chrome.storage.local.set({
    overlayPrefs: { visible: true, collapsed: false, left: 880, top: 100 },
  }));
  await page.goto(`http://127.0.0.1:${fixture.address().port}/`);
  await expect.poll(async () => (await state())?.connected, { timeout: 15000 }).toBe(true);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BROWSER-AGENT-UI');
  const send = async text => {
    // The production overlay focuses its own composer when opened. Browser
    // keyboard events exercise that real closed-shadow-root input and submit.
    await page.keyboard.type(text);
    await page.keyboard.press('Enter');
  };
  await send('Read the current page and tell me the exact acceptance code. Do not change anything.');
  await expect.poll(async () => (await state())?.entries.some(entry => entry.kind === 'agent' && entry.text.includes('OVERLAY-4729')), { timeout: 60000 }).toBe(true);
  await expect.poll(async () => (await state()).agent).toBe('idle');
  await page.screenshot({ path: join(output, 'overlay-chat.png') });
  await send('Read the current page. Fill Full name with exactly "Jamie Rivera" and Email with exactly "jamie@example.com". Do not submit or click the submit button. Verify the values afterward.');
  await expect(page.locator('#name')).toHaveValue('Jamie Rivera', { timeout: 60000 });
  await expect(page.locator('#email')).toHaveValue('jamie@example.com', { timeout: 60000 });
  await expect.poll(async () => (await state()).agent, { timeout: 60000 }).toBe('idle');
  expect(submissions).toBe(0);
  await page.screenshot({ path: join(output, 'overlay-form.png') });

  // Coordinates are fixed by this test's viewport and saved panel position.
  // Preferences assert that the actual production buttons received the click.
  await page.mouse.click(1182, 124);
  await expect.poll(async () => (await prefs()).collapsed).toBe(true);
  await page.screenshot({ path: join(output, 'overlay-orb.png') });
  await page.mouse.click(1234, 754);
  await expect.poll(async () => (await prefs()).collapsed).toBe(false);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BROWSER-AGENT-UI');
  // Storage updates precede the React render and the 180 ms expansion animation.
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(output, 'overlay-reopened.png') });
  await page.mouse.move(960, 124);
  await page.mouse.down();
  await page.mouse.move(760, 174, { steps: 10 });
  await page.mouse.up();
  await expect.poll(async () => Math.round((await prefs()).left)).toBe(680);
  const moved = await prefs();
  expect(Math.round(moved.top)).toBe(150);
  await page.mouse.click(moved.left + 336, moved.top + 24);
  await expect.poll(async () => (await prefs()).visible).toBe(false);
  const commands = await worker.evaluate(() => chrome.commands.getAll());
  expect(commands.some(command => command.name === 'toggle-overlay')).toBe(true);
  // CDP keyboard input does not dispatch native Chrome extension commands.
  // Restore via the real preference used by that command; native shortcut and
  // toolbar activation remain a separate manual check.
  await worker.evaluate(async () => {
    const { overlayPrefs } = await chrome.storage.local.get('overlayPrefs');
    await chrome.storage.local.set({ overlayPrefs: { ...overlayPrefs, visible: true } });
  });
  await expect.poll(async () => (await prefs()).visible).toBe(true);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BROWSER-AGENT-UI');
  await page.waitForTimeout(250);
  await page.setViewportSize({ width: 800, height: 400 });
  await page.waitForTimeout(250);
  await page.locator('#name').focus();
  // A dragged panel must reflow fully inside the smaller viewport, keeping its
  // composer available. The expected composer is near the bottom-right edge.
  await page.mouse.click(592, 366);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('BROWSER-AGENT-UI');
  await page.screenshot({ path: join(output, 'overlay-resized.png') });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(250);

  await send('Read the page, wait for 20 seconds, then change Full name to SHOULD_NOT_APPEAR.');
  await expect.poll(async () => (await state()).agent).not.toBe('idle');
  await page.screenshot({ path: join(output, 'overlay-busy.png') });
  await page.mouse.click(moved.left + 221, moved.top + 27);
  await expect.poll(async () => (await state()).agent, { timeout: 10000 }).toBe('idle');
  await expect(page.locator('#name')).toHaveValue('Jamie Rivera');
  await page.screenshot({ path: join(output, 'overlay-stopped.png') });
  expect(errors).toEqual([]);
  const result = {
    productionExtension: true, realChromeApis: true, liveModel: true,
    chatCode: 'passed', exactFormValues: 'passed', retractAndReopen: 'passed',
    drag: 'passed', hide: 'passed', shortcutRegistered: true,
    nativeShortcut: commands.find(command => command.name === 'toggle-overlay')?.shortcut || 'not assigned in automated profile; manual check required',
    stopButton: 'passed', resizeKeepsComposerVisible: 'passed', submissions, pageErrors: errors,
  };
  writeFileSync(join(output, 'overlay-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  if (process.env.OVERLAY_KEEP_OPEN === '1') {
    console.log('Leaving the tested production overlay open. Close this test Chrome window to finish.');
    await new Promise(resolve => context.on('close', resolve));
  }
} catch (error) {
  await page.screenshot({ path: join(output, 'overlay-failure.png') }).catch(() => {});
  const diagnostics = { error: error.message, state: await state().catch(() => null), prefs: await prefs().catch(() => null), pageErrors: errors };
  writeFileSync(join(output, 'overlay-failure.json'), JSON.stringify(diagnostics, null, 2));
  throw error;
} finally {
  await context.close();
  await new Promise(resolve => fixture.close(resolve));
}
