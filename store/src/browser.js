/* Starts Chromium with the extension loaded in a throwaway profile. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const EXTENSION = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));

module.exports = async function withExtension(viewport, run) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-store-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport, deviceScaleFactor: 2, colorScheme: 'light', locale: 'en-US',
    args: ['--mute-audio', '--autoplay-policy=no-user-gesture-required', `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`]
  });
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    await run({ context, worker, id: new URL(worker.url()).host });
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
};
