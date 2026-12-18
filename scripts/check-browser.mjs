import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';

if (!existsSync(chromium.executablePath())) {
  console.error('Browser tests are blocked: the Playwright Chromium executable is missing.');
  console.error(
    'Run npm run setup:browser with browser-download network access, then retry npm run test:e2e.',
  );
  process.exitCode = 1;
}
