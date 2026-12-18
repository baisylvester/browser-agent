import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/live',
  timeout: 180000,
  workers: 1,
  reporter: [['list']],
  outputDir: './work/live-vision-results',
});
