import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

let context: BrowserContext;
let panel: Page;
let website: Page;
test.beforeEach(async ({}, testInfo) => {
  const profiles = resolve('../../work/browser-profiles');
  mkdirSync(profiles, { recursive: true });
  const profile = mkdtempSync(`${profiles}/test-`);
  let extension = resolve('../../work/e2e-extension');
  if (testInfo.title.startsWith('screen vision')) {
    // Headless Chrome cannot click the toolbar to grant activeTab. Grant capture access
    // only to this disposable test build; the shipped manifest keeps activeTab access.
    const visualExtension = resolve('../../work/e2e-vision-extension');
    cpSync(extension, visualExtension, { recursive: true });
    extension = visualExtension;
    const path = resolve(extension, 'manifest.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.host_permissions.push('<all_urls>');
    writeFileSync(path, JSON.stringify(manifest));
  }
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).hostname;
  website = await context.newPage();
  await website.goto('http://127.0.0.1:4318/demo');
  panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.getByLabel('Backend token').fill('browser-agent-automated-test-token-4317');
  await panel.getByRole('button', { name: 'Connect backend' }).click();
  await expect(panel.getByText('Local backend connected')).toBeVisible();
  await panel.getByRole('button', { name: 'Bind tab', exact: true }).click();
  await expect(panel.getByText(/Bound to tab/)).toBeVisible();
});
test.afterEach(async () => {
  await context?.close();
});

test('screen vision captures the website before and after actions and renders a real preview', async () => {
  await panel.getByLabel('See browser screen').click();
  await expect(panel.getByLabel('See browser screen')).toBeChecked();
  await expect(panel.getByText('Vision on.', { exact: false })).toBeVisible();
  await panel
    .getByLabel('Message', { exact: true })
    .fill('Fill the application with name Alex Morgan and email alex@example.com');
  await website.bringToFront();
  // The panel is a separate tab in this harness. Submit without activating that tab.
  await panel.evaluate(() =>
    (document.querySelector('[aria-label="Send message"]') as HTMLButtonElement).click(),
  );
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
  await expect(website.locator('#full-name')).toHaveValue('Alex Morgan');
  await panel
    .getByText('Latest screen capture', { exact: true })
    .evaluate((el: HTMLElement) => el.click());
  const image = panel.getByAltText('Latest bound website screen capture');
  await expect(image).toBeVisible();
  expect(await image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(
    true,
  );
  const source = await image.getAttribute('src');
  expect(source).toMatch(/^data:image\/jpeg;base64,/);
  expect(source!.length).toBeLessThanOrEqual(1_000_000);
});

test('chat fills, authorizes real file transfer, submits once, and verifies the receipt', async () => {
  const worker = context.serviceWorkers()[0];
  const cursor = () =>
    worker.evaluate(
      async () => ((await chrome.storage.local.get('eventCursor')).eventCursor as number) ?? 0,
    );
  const cursorBefore = await cursor();
  let uploads = 0;
  let submissions = 0;
  website.on('request', (request) => {
    if (request.url().endsWith('/demo/upload')) uploads++;
    if (request.url().endsWith('/demo/submit')) submissions++;
  });
  await panel.getByLabel('Attach files').setInputFiles({
    name: 'project-brief.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('User-authorized project brief.\n'),
  });
  await expect(panel.locator('.files')).toContainText('project-brief.txt');
  await panel
    .getByLabel('Message', { exact: true })
    .fill(
      'Complete the demo application with name Alex Morgan and email alex@example.com, attach my file, and submit.',
    );
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Share this document?' })).toBeVisible();
  expect(uploads).toBe(0);
  expect(submissions).toBe(0);
  await expect(website.locator('#full-name')).toHaveValue('Alex Morgan');
  await expect(website.locator('#email')).toHaveValue('alex@example.com');
  await panel.getByRole('button', { name: 'Approve action' }).click();
  await expect(website.locator('#upload-status')).toContainText('Attached: project-brief.txt');
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  expect(uploads).toBe(1);
  expect(submissions).toBe(0);
  await panel.getByRole('button', { name: 'Approve action' }).click();
  await expect(website.locator('#receipt')).toContainText('Submission received');
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
  expect(submissions).toBe(1);
  // The task's events reached the extension through the event stream: its cursor moved past
  // every event of this workflow (creation, two approvals, dispatches, results, completion).
  await expect.poll(cursor).toBeGreaterThanOrEqual(cursorBefore + 8);
  await panel.setViewportSize({ width: 420, height: 850 });
  await panel.screenshot({ path: resolve('../browser-agent-preview.png'), fullPage: true });
});

test('takeover revokes pending approval and resumption observes the updated page', async () => {
  await panel
    .getByLabel('Message', { exact: true })
    .fill(
      'Complete the demo application with name Alex Morgan and email alex@example.com, and submit.',
    );
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  await panel.getByRole('button', { name: 'Take over' }).click();
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(panel.getByRole('button', { name: 'Approve action' })).toHaveCount(0);
  await website.locator('#description').fill('Edited during manual takeover.');
  await expect(website.locator('#receipt')).toBeHidden();
  await panel.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  await panel.getByRole('button', { name: 'Decline', exact: true }).click();
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(website.locator('#receipt')).toBeHidden();
});

test('guide mode answers website questions without changing fields', async () => {
  await panel.getByLabel('Mode', { exact: true }).selectOption('guide');
  await panel.getByLabel('Message', { exact: true }).fill('Describe this page.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
  await expect(panel.getByText(/This demo website contains/)).toBeVisible();
  await expect(website.locator('#full-name')).toHaveValue('');
  await expect(website.locator('#email')).toHaveValue('');
});

test('a second delegated task in the same document gets a fresh control epoch', async () => {
  await panel
    .getByLabel('Message', { exact: true })
    .fill('Fill the demo form with name Alex Morgan and email alex@example.com.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
  await panel
    .getByLabel('Message', { exact: true })
    .fill('Fill the demo form with name Jamie Park and email jamie@example.com.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(website.locator('#full-name')).toHaveValue('Jamie Park');
  await expect(website.locator('#email')).toHaveValue('jamie@example.com');
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
});

test('closing the panel pauses a pending task and reconnect requires explicit resumption', async () => {
  await panel.getByLabel('Message', { exact: true }).fill('Complete the demo form and submit.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  const url = panel.url();
  await panel.close();
  panel = await context.newPage();
  await panel.goto(url);
  // The service worker may still be connected, but it has already revoked execution.
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(panel.getByRole('button', { name: 'Approve action' })).toHaveCount(0);
  await expect(website.locator('#receipt')).toBeHidden();
});

test('final voice transcripts share the task runtime and voice takeover revokes the action', async () => {
  await panel.evaluate(() => {
    class FakeRecognition {
      continuous = false;
      interimResults = false;
      lang = '';
      onresult: any;
      onerror: any;
      onend: any;
      onspeechstart: any;
      constructor() {
        (window as any).__recognition = this;
      }
      start() {}
      abort() {}
    }
    (window as any).SpeechRecognition = FakeRecognition;
  });
  await panel.getByRole('button', { name: 'Talk', exact: false }).click();
  const transcript = async (text: string) =>
    panel.evaluate((value) => {
      const result = Object.assign([{ transcript: value }], { isFinal: true });
      (window as any).__recognition.onresult({ resultIndex: 0, results: [result] });
    }, text);
  await transcript('Complete the demo application and submit.');
  await expect(panel.getByText('You · voice')).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  await transcript('take over');
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(panel.getByRole('button', { name: 'Approve action' })).toHaveCount(0);
  await expect(website.locator('#receipt')).toBeHidden();
});

test('a reviewed link click survives a full document navigation without repeating the click', async () => {
  await website.goto('http://127.0.0.1:4318/demo?welcome=1');
  await panel.getByLabel('Message', { exact: true }).fill('Fill the demo application.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  await panel.getByRole('button', { name: 'Approve action' }).click();
  await expect(website).toHaveURL('http://127.0.0.1:4318/demo/next');
  await expect(website.locator('#full-name')).toHaveValue('Alex Morgan');
  await expect(panel.locator('.status')).toHaveText('COMPLETED');
});

test('changed form fields invalidate pending approval and can still be declined', async () => {
  let submissions = 0;
  website.on('request', (request) => {
    if (request.url().endsWith('/demo/submit')) submissions++;
  });
  await panel
    .getByLabel('Message', { exact: true })
    .fill('Complete the demo application and submit.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  await website.evaluate(() => {
    (document.querySelector('#description') as HTMLTextAreaElement).value = 'Changed after review';
  });
  await panel.getByRole('button', { name: 'Approve action' }).click();
  await expect(panel.getByRole('alert')).toContainText('Page details changed');
  expect(submissions).toBe(0);
  await panel.getByRole('button', { name: 'Decline', exact: true }).click();
  await expect(panel.locator('.status')).toHaveText('PAUSED');
});

test('oversized documents are rejected before being registered or transferred', async () => {
  await panel.getByLabel('Attach files').setInputFiles({
    name: 'oversized.txt',
    mimeType: 'text/plain',
    buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
  });
  await expect(panel.getByRole('alert')).toContainText('Maximum file size is 5 MB');
  await expect(panel.locator('.files')).toHaveCount(0);
  await expect(website.locator('#upload-status')).toHaveText('No document attached.');
});

test('sensitive field values are excluded from the observer payload', async () => {
  await website.evaluate(() => {
    for (const [type, autocomplete, value] of [
      ['password', '', 'PASSWORD_SENTINEL'],
      ['text', 'one-time-code', 'OTP_SENTINEL'],
      ['text', 'cc-number', 'CARD_SENTINEL'],
    ]) {
      const input = document.createElement('input');
      input.type = type;
      input.autocomplete = autocomplete as AutoFill;
      input.value = value;
      document.querySelector('form')!.append(input);
    }
  });
  const worker = context.serviceWorkers()[0];
  const observed = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((tab) => tab.url?.includes('/demo'))!;
    const saved = await chrome.storage.session.get('browserSessionId');
    return chrome.tabs.sendMessage(tab.id!, {
      type: 'observe',
      tabId: tab.id,
      browserSessionId: saved.browserSessionId,
    });
  });
  expect(observed.ok).toBe(true);
  expect(JSON.stringify(observed)).not.toContain('PASSWORD_SENTINEL');
  expect(JSON.stringify(observed)).not.toContain('OTP_SENTINEL');
  expect(JSON.stringify(observed)).not.toContain('CARD_SENTINEL');
});

test('transport disconnect clears pending review locally and reconnect never resumes automatically', async () => {
  await panel
    .getByLabel('Message', { exact: true })
    .fill('Complete the demo application and submit.');
  await panel.getByRole('button', { name: 'Send message' }).click();
  await expect(panel.getByRole('heading', { name: 'Allow this website action?' })).toBeVisible();
  const worker = context.serviceWorkers()[0];
  // Replace the real authenticated device connection, then close the replacement.
  // This drops the extension transport without stopping unrelated backend processes.
  await worker.evaluate(async () => {
    const saved = await chrome.storage.local.get('deviceId');
    const replacement = new WebSocket('ws://127.0.0.1:4318/device');
    await new Promise<void>((resolve, reject) => {
      replacement.onopen = () =>
        replacement.send(
          JSON.stringify({
            type: 'auth',
            token: 'browser-agent-automated-test-token-4317',
            deviceId: saved.deviceId,
          }),
        );
      replacement.onmessage = (event) => {
        if (JSON.parse(event.data).type === 'ready') {
          replacement.close();
          resolve();
        }
      };
      replacement.onerror = () => reject(new Error('Replacement transport failed.'));
    });
  });
  await expect(panel.getByRole('alert')).toContainText('Disconnected');
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(panel.getByRole('button', { name: 'Approve action' })).toHaveCount(0);
  await panel.getByRole('button', { name: 'Settings' }).click();
  await panel.getByRole('button', { name: 'Connect backend' }).click();
  await expect(panel.getByText('Local backend connected')).toBeVisible();
  await expect(panel.locator('.status')).toHaveText('PAUSED');
  await expect(website.locator('#receipt')).toBeHidden();
});
