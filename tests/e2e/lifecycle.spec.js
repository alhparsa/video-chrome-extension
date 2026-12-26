const { test, expect } = require('../support/fixtures');

test.describe('extension lifecycle', () => {
  test('the browser-level theater command does not claim Find', async ({ vp }) => {
    const commands = await vp.inWorker(() => chrome.commands.getAll());
    const theater = commands.find((command) => command.name === 'toggle-fullwindow');
    expect(theater).toBeTruthy();
    // Version 1.0 asked for "Ctrl+F" on macOS, which Chrome reads as Cmd+F.
    expect(['⌘F', '⌃F', 'Ctrl+F', 'Command+F']).not.toContain(theater.shortcut);
    expect(['', '⌥⇧F', 'Alt+Shift+F']).toContain(theater.shortcut);
  });

  test('the toolbar command toggles theater mode in the active tab', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.bringToFront();

    // What chrome.commands.onCommand runs (a browser-level shortcut cannot be
    // pressed from a test).
    await vp.inWorker(() => toggleTheaterInActiveTab());
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
    await vp.inWorker(() => toggleTheaterInActiveTab());
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);

    // With the video in an iframe, the command finds it there.
    await vp.open(page, 'frames.html');
    await vp.ready(page, { frame: '/basic.html' });
    await vp.inWorker(() => toggleTheaterInActiveTab());
    await expect.poll(async () => (await vp.debug(page, { frame: '/basic.html' })).theater).toBe(true);
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
  });

  test('injecting the scripts a second time changes nothing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const tab = await vp.tabId(page);

    expect(await vp.inWorker((id) => injectContentScripts(id), tab)).toBe(true);
    expect(await vp.inWorker((id) => injectContentScripts(id), tab)).toBe(true);

    await vp.clearPageKeys(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await page.waitForTimeout(300);
    expect(await vp.rate(page)).toBe(1.1); // one step, not one per copy
    expect(await vp.pageKeys(page, {})).toEqual([]);

    await vp.hoverVideo(page);
    expect(await page.locator('velocity-player-ui').count()).toBe(1);
  });

  test('after the extension is reloaded, open tabs keep working without a page reload', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await vp.hoverVideo(page);
    await page.mouse.move(4, 4);

    // The Reload button on chrome://extensions.
    await vp.reloadExtension();
    await page.bringToFront();

    // The new copy is injected into the already-open tab and takes over.
    await vp.ready(page);
    await vp.clearPageKeys(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await page.waitForTimeout(300);
    expect(await vp.rate(page)).toBe(1.2); // the old copy did not also handle it
    // The key is still kept from the page's ordinary (bubble-phase) handlers.
    // A listener the page put on window in the capture phase now runs before
    // the re-injected copy; only a tab refresh restores first place there.
    expect(await vp.pageKeys(page, { phase: 'document-bubble' })).toEqual([]);

    await page.keyboard.press('Meta+f');
    expect((await vp.debug(page)).theater).toBe(false);

    await vp.hoverVideo(page);
    expect(await page.locator('velocity-player-ui').count()).toBe(1);
    await expect.poll(() => vp.badge(page)).toBe('1.2×');
  });

  test('reloading while in theater mode puts the page back first', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);

    await vp.reloadExtension();
    await page.bringToFront();
    await vp.ready(page);

    // The old copy noticed it was orphaned and undid its changes.
    await expect.poll(async () => (await page.locator('#player').boundingBox()).width, { timeout: 8000 }).toBe(640);
    expect(await page.locator('#player').getAttribute('popover')).toBeNull();
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).not.toBe('hidden');
    expect((await vp.debug(page)).theater).toBe(false);
  });

  test('a disabled extension lets go of the keyboard, and picks up again when re-enabled', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await vp.hoverVideo(page);

    await vp.setExtensionEnabled(false);
    await page.bringToFront();
    await vp.clearPageKeys(page);

    // The copy left behind in the tab must not keep eating keys.
    await page.keyboard.press('s');
    await page.keyboard.press('f');
    const seen = await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble' });
    expect(seen.map((entry) => entry.code)).toEqual(['KeyS', 'KeyF']);
    expect(seen.every((entry) => entry.prevented === false)).toBe(true);
    expect(await vp.rate(page)).toBe(1.1);
    expect(await page.locator('velocity-player-ui').count()).toBe(0);

    await vp.setExtensionEnabled(true);
    await page.bringToFront();
    await vp.ready(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
  });

  test('the service worker can be shut down at any time', async ({ page, vp }) => {
    await vp.open(page, 'frames.html');
    await vp.ready(page, { frame: '/basic.html' });
    const frame = page.frameLocator('#player-frame');
    await frame.locator('#play').click();
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.currentTime > 0)).toBe(true);
    await page.locator('#button').click();
    await page.locator('#button').blur();
    await expect.poll(async () => (await vp.debug(page)).tab.primaryFrameId).not.toBeNull();

    // Chrome stops the worker after about 30 idle seconds.
    await vp.stopWorker();
    await page.bringToFront();
    await page.locator('#button').click();
    await page.locator('#button').blur();

    // A key in the parent page still reaches the video in the iframe: the
    // worker wakes up and restores what it knew about the tab.
    await page.keyboard.press('s');
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.playbackRate)).toBe(1.1);
    await expect.poll(() => vp.badge(page)).toBe('1.1×');

    // Theater mode needs the worker for the frame handshake.
    await vp.stopWorker();
    await page.bringToFront();
    await page.locator('#button').click();
    await page.locator('#button').blur();
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
    expect(await page.locator('#player-frame').boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  });

  test('videos in srcdoc frames are handled', async ({ page, vp }) => {
    await vp.open(page, 'blank.html');
    await page.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.id = 'inline';
      frame.style.cssText = 'width:700px;height:420px;border:0';
      frame.srcdoc = `<body style="margin:0"><video id="v" style="width:640px;height:360px" src="${location.origin}/media/clip.webm" preload="auto"></video><button id="play" onclick="document.getElementById('v').play()">Play</button></body>`;
      document.body.appendChild(frame);
    });

    const frame = page.frameLocator('#inline');
    await frame.locator('#play').click();
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.currentTime > 0)).toBe(true);
    await page.keyboard.press('s');
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.playbackRate)).toBe(1.1);
    await expect.poll(() => vp.badge(page)).toBe('1.1×');
  });

  test('a page that rewrites itself with document.open() does not lose the shortcuts', async ({ page, vp }) => {
    await vp.open(page, 'blank.html');
    await page.evaluate(() => {
      document.open();
      document.write('<!doctype html><title>Rewritten</title><body><video id="v" style="width:640px;height:360px" src="media/clip.webm" preload="auto"></video><button id="play">Play</button></body>');
      document.close();
      document.getElementById('play').addEventListener('click', () => document.getElementById('v').play());
      window.__keys = [];
      document.addEventListener('keydown', (event) => window.__keys.push({ type: 'keydown', code: event.code }));
    });

    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('v').currentTime > 0);
    // document.open() removed every listener on the window; they are restored
    // by the next heartbeat.
    await expect.poll(async () => {
      await page.keyboard.press('s');
      return vp.rate(page);
    }, { timeout: 8000, intervals: [500] }).toBeGreaterThan(1);
  });
});
