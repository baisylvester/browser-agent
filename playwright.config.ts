import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45000,
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  outputDir: '../../work/playwright-results',
  // Builds the test extension and runs the backend on port 4318; see the file for why
  // this replaces Playwright's webServer option.
  globalSetup: './tests/e2e/global-setup.ts',
});
