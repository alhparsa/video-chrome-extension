const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: 'tests/e2e',
  globalSetup: require.resolve('./tests/support/global-setup.js'),
  timeout: 45000,
  expect: { timeout: 7000 },
  // Every test launches its own browser profile with the extension loaded, so
  // tests are isolated from each other and can run side by side.
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results'
});
