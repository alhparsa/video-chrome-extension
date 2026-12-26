const { defineConfig } = require('@playwright/test');

// Opt-in checks against real sites (network required): npm run test:live
module.exports = defineConfig({
  testDir: 'tests/live',
  globalSetup: require.resolve('./tests/support/global-setup.js'),
  timeout: 120000,
  expect: { timeout: 10000 },
  workers: 1,
  reporter: [['list']],
  outputDir: 'test-results/live-artifacts'
});
