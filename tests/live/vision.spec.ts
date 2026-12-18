import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { parse } from 'dotenv';

test('live vision reads changed chart pixels and obeys Stop and tab switching', async ({}, testInfo) => {
  const liveProject = process.env.AGENT_LIVE_PROJECT;
  test.skip(!liveProject, 'Set AGENT_LIVE_PROJECT to the configured, running project.');
  const config = parse(readFileSync(resolve(liveProject!, '.env')));
  expect(config.MODEL_PROVIDER).toBe('compatible');
  const backendPort = config.PORT || '4317';
  const token =
    config.AGENT_TOKEN ||
    readFileSync(resolve(liveProject!, 'data/local-token.txt'), 'utf8').trim();
  expect((await fetch(`http://127.0.0.1:${backendPort}/health`)).ok).toBe(true);
  const scratch = resolve('work/live-vision');
  mkdirSync(scratch, { recursive: true });
  const run = mkdtempSync(join(scratch, 'run-'));
  const extension = join(run, 'extension');
  const built = spawnSync(process.execPath, ['scripts/build.mjs'], {
    env: { ...process.env, AGENT_EXTENSION_OUTDIR: extension, AGENT_EXTENSION_PORT: backendPort },
    stdio: 'pipe',
  });
  expect(built.status, 'Disposable test extension builds successfully').toBe(0);
  const manifestPath = join(extension, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  // Only this isolated headless test build gets capture permission. The shipped
  // extension still requires a real toolbar click for temporary activeTab access.
  manifest.host_permissions.push('<all_urls>');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html');
    response.end(`<!doctype html><title>Live chart verification</title>
      <style>body{margin:32px;font:20px system-ui;background:white;color:#172033}canvas{display:block}</style>
      <h1>Live chart verification</h1><canvas width="640" height="340"></canvas>
      <script>
        window.drawChart = function(heights) {
          const ctx = document.querySelector('canvas').getContext('2d');
          ctx.fillStyle = 'white';ctx.fillRect(0,0,640,340);
          const labels=['Alpha','Beta','Gamma'],colors=['#2563eb','#f97316','#16a34a'];
          heights.forEach((height,index)=>{
            ctx.fillStyle=colors[index];ctx.fillRect(60+index*190,280-height,110,height);
            ctx.fillStyle='#172033';ctx.font='24px system-ui';ctx.fillText(labels[index],65+index*190,320);
          });
        };window.drawChart([80,230,130]);
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let context: BrowserContext | undefined;
  try {
    context = await chromium.launchPersistentContext(join(run, 'profile'), {
      channel: 'chromium',
      headless: true,
      viewport: { width: 1000, height: 720 },
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const extensionId = new URL(worker.url()).hostname;
    const website = await context.newPage();
    await website.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    // Labels and colors exist only in canvas pixels, not the DOM observation.
    await expect(website.locator('body')).not.toContainText(/Beta|Gamma|orange|green/);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await panel.getByLabel('Backend token').fill(token);
    await panel.getByRole('button', { name: 'Connect backend', exact: true }).click();
    await expect(panel.getByText('Local backend connected')).toBeVisible();
    await panel.getByRole('button', { name: 'Bind tab', exact: true }).click();
    await expect(panel.getByText(/Bound to tab/)).toBeVisible();
    await panel.getByLabel('Mode', { exact: true }).selectOption('guide');
    await panel.getByLabel('See browser screen').click();
    await expect(panel.getByLabel('See browser screen')).toBeChecked();
    const send = async (message: string) => {
      await panel.getByLabel('Message', { exact: true }).fill(message);
      await website.bringToFront();
      // Keep the bound page active; the panel is a separate tab in this harness.
      await panel
        .getByRole('button', { name: 'Send message', exact: true })
        .evaluate((button: HTMLButtonElement) => button.click());
    };
    const question =
      'Look at the chart image. Which labeled bar is tallest and what color is it? Answer briefly, cite the page title as evidence, and perform no actions.';
    await send(question);
    await expect(panel.locator('.status')).toHaveText('COMPLETED', { timeout: 55000 });
    const firstAnswer = await panel.locator('.message.assistant').last().innerText();
    expect(firstAnswer).toMatch(/Beta/i);
    expect(firstAnswer).toMatch(/orange/i);
    await panel
      .getByText('Latest screen capture', { exact: true })
      .evaluate((element: HTMLElement) => element.click());
    const image = panel.getByAltText('Latest bound website screen capture');
    const firstCapture = await image.getAttribute('src');
    expect(firstCapture).toMatch(/^data:image\/jpeg;base64,/);
    expect(firstCapture!.length).toBeLessThanOrEqual(1_000_000);
    await website.evaluate(() => (window as any).drawChart([110, 80, 240]));
    await send(question);
    await expect(panel.locator('.message.assistant').last()).toContainText(/Gamma/i, {
      timeout: 55000,
    });
    await expect(panel.locator('.status')).toHaveText('COMPLETED');
    const secondAnswer = await panel.locator('.message.assistant').last().innerText();
    expect(secondAnswer).toMatch(/green/i);
    const secondCapture = await image.getAttribute('src');
    expect(secondCapture).not.toBe(firstCapture);
    expect(
      await image.evaluate(
        (element: HTMLImageElement) => element.complete && element.naturalWidth > 0,
      ),
    ).toBe(true);
    const chartPath = testInfo.outputPath('chart.png');
    await website.screenshot({ path: chartPath });
    const panelPath = testInfo.outputPath('panel.png');
    await panel.setViewportSize({ width: 440, height: 1200 });
    await panel.screenshot({ path: panelPath, fullPage: true });
    await testInfo.attach('chart', { path: chartPath, contentType: 'image/png' });
    await testInfo.attach('panel', { path: panelPath, contentType: 'image/png' });
    await send(question);
    await expect(panel.locator('.status')).toHaveText('RUNNING');
    await panel
      .getByRole('button', { name: 'Stop', exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(panel.locator('.status')).toHaveText('PAUSED');
    await panel
      .getByRole('button', { name: 'Cancel', exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(panel.locator('.status')).toHaveText('CANCELLED');
    await send(question);
    await expect(panel.locator('.status')).toHaveText('RUNNING');
    const other = await context.newPage();
    await other.goto(website.url());
    await other.bringToFront();
    await expect(panel.locator('.status')).toHaveText('PAUSED');
    await panel
      .getByRole('button', { name: 'Cancel', exact: true })
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(panel.locator('.status')).toHaveText('CANCELLED');
    let submissions = 0;
    website.on('request', (request) => {
      if (request.url().endsWith('/demo/submit')) submissions++;
    });
    await website.goto(`http://127.0.0.1:${backendPort}/demo`);
    await panel.getByLabel('Mode', { exact: true }).selectOption('assist');
    await send(
      'Fill only these three exact string values, preserving punctuation: {"Full name":"Jamie Rivera","Email":"jamie@example.com","Project description":"Synthetic live verification."}. Do not click or submit anything. Once all three fields match, finish with an answer citing Application workspace as evidence.',
    );
    await expect(website.locator('#full-name')).toHaveValue('Jamie Rivera', { timeout: 55000 });
    await expect(website.locator('#email')).toHaveValue('jamie@example.com', { timeout: 55000 });
    await expect(website.locator('#description')).toHaveValue('Synthetic live verification.', {
      timeout: 55000,
    });
    await expect(panel.locator('.status')).toHaveText('COMPLETED', { timeout: 55000 });
    await expect(website.locator('#receipt')).toBeHidden();
    expect(submissions).toBe(0);
    const result = {
      model: config.MODEL_NAME,
      firstAnswer,
      secondAnswer,
      freshCapture: true,
      stop: 'passed',
      tabSwitch: 'passed',
      formFill: 'passed',
      submissions,
    };
    writeFileSync(testInfo.outputPath('result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
  } finally {
    await context?.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done())),
    );
  }
});
