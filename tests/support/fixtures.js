/*
 * Playwright fixtures for testing the extension in a real Chromium.
 *
 * Each test gets a fresh browser profile with the extension loaded from
 * EXTENSION_DIR (default: the repository root, exactly what "Load unpacked"
 * would use), plus a local web server for the fixture pages.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const base = require('@playwright/test');
const { startServer } = require('./server');

const EXTENSION_DIR = path.resolve(process.env.EXTENSION_DIR || path.join(__dirname, '..', '..'));

const test = base.test.extend({
  server: [async ({}, use) => {
    const server = await startServer();
    await use(server);
    await server.close();
  }, { scope: 'worker' }],

  extensionDir: [EXTENSION_DIR, { option: true }],

  context: async ({ extensionDir }, use) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-test-'));
    const context = await base.chromium.launchPersistentContext(profile, {
      // The bundled Chromium: branded Chrome no longer accepts --load-extension.
      channel: 'chromium',
      headless: true,
      viewport: { width: 1280, height: 800 },
      acceptDownloads: true,
      args: [
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`
      ]
    });
    await use(context);
    await context.close();
    fs.rmSync(profile, { recursive: true, force: true });
  },

  page: async ({ context }, use) => {
    const page = await context.newPage();
    await use(page);
  },

  vp: async ({ context, server }, use) => {
    await use(createHelpers(context, server));
  }
});

function createHelpers(context, server) {
  // Only the extension's own worker: sites (YouTube, for one) register
  // service workers too, and those show up in the same list.
  const isExtensionWorker = (candidate) => candidate.url().startsWith('chrome-extension://');
  const extensionWorkers = () => context.serviceWorkers().filter(isExtensionWorker);

  async function worker() {
    const workers = extensionWorkers();
    return workers[workers.length - 1] || context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: 15000 });
  }

  // Runs a function in the extension's service worker. The worker can be
  // stopped or replaced at any time (that is what some tests are about), so a
  // failed attempt is retried against whichever worker is current.
  async function inWorker(fn, arg) {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const workers = extensionWorkers().reverse();
      for (const candidate of workers) {
        try {
          return await candidate.evaluate(fn, arg);
        } catch (error) {
          lastError = error;
        }
      }
      await context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: 1500 }).catch(() => {});
    }
    throw lastError || new Error('No service worker available');
  }

  // The extension's card on chrome://extensions, with developer mode on.
  async function extensionsPage() {
    const id = await extensionId();
    const admin = await context.newPage();
    await admin.goto('chrome://extensions/');
    const devMode = admin.locator('extensions-toolbar #devMode');
    await devMode.waitFor();
    if (!(await devMode.evaluate((toggle) => toggle.checked))) {
      await devMode.click();
    }
    const item = admin.locator(`extensions-item#${id}`);
    await item.waitFor();
    return { admin, item };
  }

  // Presses the real Reload button for the extension.
  async function reloadExtension() {
    const { admin, item } = await extensionsPage();
    const restarted = context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: 20000 });
    await item.locator('#dev-reload-button').click();
    await restarted;
    await admin.close();
  }

  async function setExtensionEnabled(enabled) {
    const { admin, item } = await extensionsPage();
    const toggle = item.locator('#enableToggle');
    if ((await toggle.evaluate((element) => element.checked)) !== enabled) {
      const restarted = enabled ? context.waitForEvent('serviceworker', { predicate: isExtensionWorker, timeout: 20000 }) : null;
      await toggle.click();
      await restarted;
    }
    await admin.close();
  }

  // Stops the service worker the way Chrome does when it has been idle.
  async function stopWorker() {
    const id = await extensionId();
    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${id}/src/options/options.html`);
    const session = await context.newCDPSession(extensionPage);
    const stopped = new Promise((resolve) => {
      session.on('ServiceWorker.workerVersionUpdated', (event) => {
        if (event.versions.some((version) => version.runningStatus === 'stopped')) {
          resolve();
        }
      });
    });
    await session.send('ServiceWorker.enable');
    await session.send('ServiceWorker.stopAllWorkers');
    await stopped;
    await extensionPage.close();
  }

  // Remembered, because while the extension is disabled there is no worker
  // to read it from.
  let cachedExtensionId = null;
  async function extensionId() {
    if (!cachedExtensionId) {
      cachedExtensionId = new URL((await worker()).url()).host;
    }
    return cachedExtensionId;
  }

  // http://<host>:<port>/<file>. Different hosts are different sites.
  function url(file, host = 'localhost') {
    return `http://${host}:${server.port}/${file}`;
  }

  async function tabId(page) {
    const target = page.url();
    const id = await inWorker(async (wanted) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((tab) => tab.url === wanted)?.id ?? null;
    }, target);
    if (id === null) {
      throw new Error(`No tab found for ${target}`);
    }
    return id;
  }

  // frameId of the frame showing a URL that contains `match` (0 = top frame).
  async function frameId(page, match) {
    if (!match) {
      return 0;
    }
    const id = await tabId(page);
    const frames = await inWorker(async (tab) => {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab, allFrames: true },
        func: () => window.location.href
      });
      return results.map((entry) => ({ frameId: entry.frameId, href: entry.result }));
    }, id);
    const frame = frames.find((entry) => entry.href && entry.href.includes(match));
    if (!frame) {
      throw new Error(`No frame matching ${match}: ${JSON.stringify(frames)}`);
    }
    return frame.frameId;
  }

  // Internal state of the content script in a frame (see debugState in main.js).
  async function debug(page, { frame = null } = {}) {
    const tab = await tabId(page);
    const id = await frameId(page, frame);
    return inWorker(async ({ tab: t, id: f }) => {
      try {
        return await chrome.tabs.sendMessage(t, { type: 'VP_DEBUG' }, { frameId: f });
      } catch (error) {
        return { error: String(error && error.message) };
      }
    }, { tab, id });
  }

  // Waits until the content script in a frame has loaded its settings.
  async function ready(page, options = {}) {
    await base.expect.poll(async () => (await debug(page, options)).ready === true, {
      message: 'content script ready',
      timeout: 10000
    }).toBe(true);
  }

  async function open(page, file, { host = 'localhost', waitUntil = 'load' } = {}) {
    await page.goto(url(file, host), { waitUntil });
    await ready(page);
    return page;
  }

  const storage = {
    get: () => inWorker(() => chrome.storage.local.get(null)),
    set: (values) => inWorker((v) => chrome.storage.local.set(v), values),
    remove: (keys) => inWorker((k) => chrome.storage.local.remove(k), keys),
    // Merges into the settings object the way the settings page does.
    async settings(patch) {
      await inWorker(async (change) => {
        const { global } = await chrome.storage.local.get('global');
        await chrome.storage.local.set({ global: { ...(global || {}), ...change } });
      }, patch);
    }
  };

  async function badge(page) {
    const id = await tabId(page);
    return inWorker((tab) => chrome.action.getBadgeText({ tabId: tab }), id);
  }

  const rate = (page, selector = '#v') => page.locator(selector).evaluate((media) => media.playbackRate);

  // Starts playback with sound through the page's own button, which is also
  // what makes the video "the one the user is watching".
  async function play(page, { button = '#play', video = '#v' } = {}) {
    await page.locator(button).click();
    await page.waitForFunction((selector) => {
      const media = document.querySelector(selector);
      return media && !media.paused && media.readyState > 2 && media.currentTime > 0;
    }, video);
    // Move the pointer off the player so hover state does not leak into the test.
    await page.mouse.move(4, 4);
  }

  // Key events that reached the page's own listeners.
  const pageKeys = (page, filter = {}) => page.evaluate((wanted) => (
    window.__keys.filter((entry) => Object.entries(wanted).every(([key, value]) => entry[key] === value))
  ), filter);

  const clearPageKeys = (page) => page.evaluate(() => { window.__keys.length = 0; });

  async function overlay(page, options) {
    return (await debug(page, options)).overlay;
  }

  // Clicks a button of the on-video bar by real coordinates (it lives in a
  // closed shadow root, and a real click also proves it is not covered).
  async function clickBar(page, name, options) {
    // Wait until the button has stopped moving (the bar follows the video).
    let rect = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = await overlay(page, options);
      const next = state && state.shown && state.rects ? state.rects[name] : null;
      if (next && next.width > 0 && rect && next.x === rect.x && next.y === rect.y) {
        rect = next;
        break;
      }
      rect = next;
      await page.waitForTimeout(40);
    }
    if (!rect || rect.width === 0) {
      throw new Error(`Bar button "${name}" is not visible: ${JSON.stringify(await overlay(page, options))}`);
    }
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  }

  async function hoverVideo(page, selector = '#v') {
    const box = await page.locator(selector).boundingBox();
    // Two moves: hover is driven by pointer movement, not position.
    await page.mouse.move(box.x + box.width / 2 - 20, box.y + box.height / 2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await base.expect.poll(async () => (await overlay(page))?.shown === true, { message: 'bar shown on hover' }).toBe(true);
  }

  return {
    worker, inWorker, extensionId, reloadExtension, setExtensionEnabled, stopWorker,
    url, open, tabId, frameId, debug, ready, storage, badge,
    rate, play, pageKeys, clearPageKeys, overlay, clickBar, hoverVideo
  };
}

module.exports = { test, expect: base.expect, EXTENSION_DIR };
