/*
 * The popup and the settings page, driven through their real markup and
 * checked against what actually happens in a tab.
 */
const { test, expect } = require('../support/fixtures');

const stored = async (vp, key) => (await vp.storage.get())[key];

// A toolbar popup cannot be opened from a test, so the same page is loaded in
// a tab and told which tab it belongs to.
async function openPopup(context, vp, target) {
  const tab = await vp.tabId(target);
  const id = await vp.extensionId();
  const popup = await context.newPage();
  await popup.addInitScript((tabId) => {
    chrome.tabs.query = async () => [{ id: tabId }];
  }, tab);
  await popup.goto(`chrome-extension://${id}/src/popup/popup.html`);
  return popup;
}

async function openSettings(context, vp) {
  const id = await vp.extensionId();
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/src/options/options.html`);
  await settings.locator('#shortcut-grid .key').first().waitFor();
  return settings;
}

const setting = (page, name) => page.locator(`[data-setting="${name}"]`);
const shortcutKey = (page, action) => page.locator(`#shortcut-grid .key[data-shortcut="${action}"]`);

test.describe('toolbar popup', () => {
  test('shows the tab\'s video and controls it', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const popup = await openPopup(context, vp, page);

    await expect(popup.locator('#controls')).toBeVisible();
    await expect(popup.locator('#site-name')).toHaveText('localhost');
    await expect(popup.locator('#rate-text')).toHaveText('1.00×');
    // This video plays a plain URL, which a cast device could load.
    await expect(popup.locator('#cast-btn')).toBeVisible();
    await expect(popup.locator('#pip-btn')).toBeVisible();

    await popup.locator('#faster-btn').click();
    await popup.locator('#faster-btn').click();
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await expect(popup.locator('#rate-text')).toHaveText('1.20×');
    await popup.locator('#slower-btn').click();
    await expect.poll(() => vp.rate(page)).toBe(1.1);

    await popup.locator('#presets button[data-speed="2"]').click();
    await expect.poll(() => vp.rate(page)).toBe(2);
    await expect(popup.locator('#rate-text')).toHaveText('2.00×');

    await popup.locator('#speed-slider').fill('1.5');
    await expect.poll(() => vp.rate(page)).toBe(1.5);

    // A change made in the page shows up in the popup.
    await page.keyboard.press('s');
    await expect(popup.locator('#rate-text')).toHaveText('1.60×');

    await popup.locator('#fullwindow-btn').click();
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
    await expect(popup.locator('#status-pill')).toHaveText('Theater on');
    await popup.locator('#fullwindow-btn').click();
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);
  });

  test('the volume control goes from 0% to a boost', async ({ page, vp, context }) => {
    await vp.open(page, 'audio.html');
    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('a').currentTime > 0);
    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#controls')).toBeVisible();
    await expect(popup.locator('#boost-text')).toHaveText('100%');

    await popup.locator('#boost-down-btn').click();
    await expect(popup.locator('#boost-text')).toHaveText('90%');
    await expect.poll(() => page.locator('#a').evaluate((audio) => audio.volume)).toBeCloseTo(0.9, 5);

    for (let i = 0; i < 9; i += 1) {
      await popup.locator('#boost-down-btn').click();
    }
    await expect(popup.locator('#boost-text')).toHaveText('0%');
    await expect(popup.locator('#boost-down-btn')).toBeDisabled();
    expect(await page.locator('#a').evaluate((audio) => audio.volume)).toBe(0);

    await popup.locator('#boost-up-btn').click();
    await expect(popup.locator('#boost-text')).toHaveText('10%');
    await expect(popup.locator('#boost-down-btn')).toBeEnabled();

    // The site muting the media shows up as such.
    await page.locator('#a').evaluate((audio) => { audio.muted = true; });
    await expect(popup.locator('#boost-text')).toHaveText('Muted');
    await popup.locator('#boost-up-btn').click();
    await expect(popup.locator('#boost-text')).toHaveText('10%');
  });

  test('picture in picture and screenshot work from the popup', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#controls')).toBeVisible();

    const download = page.waitForEvent('download');
    await popup.locator('#screenshot-btn').click();
    expect((await download).suggestedFilename()).toMatch(/^Basic player @ \d+-\d\d\.png$/);

    test.skip(!(await page.evaluate(() => document.pictureInPictureEnabled)), 'Picture in picture is not available in this browser build');
    await popup.locator('#pip-btn').click();
    await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.id || null)).toBe('v');
  });

  test('finds the video when it is inside a cross-origin iframe', async ({ page, vp, context }) => {
    await vp.open(page, 'frames.html');
    await vp.ready(page, { frame: '/basic.html' });
    const frame = page.frameLocator('#player-frame');
    await frame.locator('#play').click();
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.currentTime > 0)).toBe(true);

    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#controls')).toBeVisible();
    await expect(popup.locator('#site-name')).toHaveText('localhost');

    await popup.locator('#faster-btn').click();
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.playbackRate)).toBe(1.1);
    await popup.locator('#fullwindow-btn').click();
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
  });

  test('says so when the page has no media, and when the page cannot be controlled', async ({ page, vp, context }) => {
    await vp.open(page, 'blank.html');
    let popup = await openPopup(context, vp, page);
    await expect(popup.locator('#message')).toContainText('No video or audio');
    await expect(popup.locator('#controls')).toBeHidden();
    await expect(popup.locator('#site-toggle')).toBeChecked();
    await popup.close();

    // A browser page: extensions are not allowed to run there.
    const tab = await vp.tabId(page);
    await page.goto('chrome://version/');
    const id = await vp.extensionId();
    popup = await context.newPage();
    await popup.addInitScript((tabId) => { chrome.tabs.query = async () => [{ id: tabId }]; }, tab);
    await popup.goto(`chrome-extension://${id}/src/popup/popup.html`);
    await expect(popup.locator('#message')).toContainText('can’t run on this page');
    await expect(popup.locator('#controls')).toBeHidden();
  });

  test('turns the extension and the on-video controls off and on for the site', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.1 });
    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#controls')).toBeVisible();

    // The saved speed is visible and can be forgotten without touching the video.
    await expect(popup.locator('#saved-row')).toBeVisible();
    await expect(popup.locator('#saved-text')).toContainText('1.1×');
    await popup.locator('#forget-btn').click();
    await expect.poll(() => stored(vp, 'site:localhost')).toBeUndefined();
    await expect(popup.locator('#saved-row')).toBeHidden();
    expect(await vp.rate(page)).toBe(1.1);

    // On-video controls for this site.
    await expect(popup.locator('#overlay-toggle')).toBeChecked();
    await popup.locator('#overlay-toggle').uncheck();
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ overlayHidden: true });
    await expect.poll(async () => (await vp.debug(page)).site.overlayHidden).toBe(true);
    await popup.locator('#overlay-toggle').check();
    await expect.poll(() => stored(vp, 'site:localhost')).toBeUndefined();

    // The whole extension for this site.
    await popup.locator('#site-toggle').click();
    await expect.poll(async () => (await vp.storage.get()).global.blocklist).toEqual(['localhost']);
    await expect.poll(async () => (await vp.debug(page)).active).toBe(false);
    await expect(popup.locator('#site-toggle')).not.toBeChecked();
    await expect(popup.locator('#controls')).toBeHidden();
    await expect(popup.locator('#status-pill')).toHaveText('Off');
    await expect.poll(() => vp.badge(page)).toBe('OFF');

    await popup.locator('#site-toggle').click();
    await expect.poll(async () => (await vp.storage.get()).global.blocklist).toEqual([]);
    await expect.poll(async () => (await vp.debug(page)).active).toBe(true);
    await expect(popup.locator('#site-toggle')).toBeChecked();
    await expect(popup.locator('#controls')).toBeVisible();
  });
});

test.describe('settings page', () => {
  test('a recorded shortcut works in an open tab straight away', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const settings = await openSettings(context, vp);

    // Plain key.
    await shortcutKey(settings, 'speedUp').click();
    await expect(shortcutKey(settings, 'speedUp')).toHaveAttribute('data-recording', 'true');
    await settings.keyboard.press('e');
    await expect.poll(async () => (await vp.storage.get()).global?.shortcuts.speedUp).toBe('KeyE');
    await expect(shortcutKey(settings, 'speedUp')).toHaveText('E');

    // With modifiers: a lone modifier is not accepted as the shortcut.
    await shortcutKey(settings, 'speedDown').click();
    await settings.keyboard.down('Shift');
    await expect(shortcutKey(settings, 'speedDown')).toHaveAttribute('data-recording', 'true');
    await settings.keyboard.press('e');
    await settings.keyboard.up('Shift');
    await expect.poll(async () => (await vp.storage.get()).global.shortcuts.speedDown).toBe('Shift+KeyE');

    // Backspace clears, Escape cancels.
    await shortcutKey(settings, 'resetSpeed').click();
    await settings.keyboard.press('Backspace');
    await expect.poll(async () => (await vp.storage.get()).global.shortcuts.resetSpeed).toBe('');
    await expect(shortcutKey(settings, 'resetSpeed')).toHaveAttribute('data-empty', 'true');
    await shortcutKey(settings, 'toggleSpeed').click();
    await settings.keyboard.press('Escape');
    await expect(shortcutKey(settings, 'toggleSpeed')).toHaveAttribute('data-recording', 'false');
    expect((await vp.storage.get()).global.shortcuts.toggleSpeed).toBe('KeyZ');

    // In the tab that was already open.
    await page.bringToFront();
    await page.keyboard.press('e');
    await page.keyboard.press('e');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await page.keyboard.press('Shift+e');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await vp.clearPageKeys(page);
    await page.keyboard.press('s'); // the old key
    await page.keyboard.press('d'); // the cleared one
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble' })).toHaveLength(2);
    expect(await vp.rate(page)).toBe(1.1);
  });

  test('a shortcut already in use is flagged', async ({ vp, context }) => {
    const settings = await openSettings(context, vp);
    await shortcutKey(settings, 'speedDown').click();
    await settings.keyboard.press('s'); // taken by "Speed up"
    await expect.poll(async () => (await vp.storage.get()).global.shortcuts.speedDown).toBe('KeyS');

    const error = shortcutKey(settings, 'speedDown').locator('xpath=..').locator('.error');
    await expect(error).toBeVisible();
    await expect(error).toContainText('Speed up');
  });

  test('switches and numbers are saved as they change and reach open tabs', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const settings = await openSettings(context, vp);

    await setting(settings, 'speedStep').fill('0.25');
    await setting(settings, 'speedStep').blur();
    await settings.locator('#position button[data-position="bottom-right"]').click();
    await setting(settings, 'rememberSpeed').selectOption('global');
    await setting(settings, 'presets').fill('1, 1.25, 3');
    await setting(settings, 'presets').blur();
    // Turning the bar off also disables the options that only apply to it.
    await setting(settings, 'overlayEnabled').uncheck();
    await expect(settings.locator('#position button[data-position="top-left"]')).toBeDisabled();

    await expect.poll(async () => {
      const { global } = await vp.storage.get();
      return global && [global.speedStep, global.overlayEnabled, global.rememberSpeed, global.presets, global.overlayPos];
    }).toEqual([0.25, false, 'global', [1, 1.25, 3], { x: 1, y: 1 }]);

    await page.bringToFront();
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.25);
    await expect.poll(() => stored(vp, 'lastSpeed')).toBe(1.25);

    // Nonsense input falls back instead of being stored.
    await settings.bringToFront();
    await setting(settings, 'speedStep').fill('-4');
    await setting(settings, 'speedStep').blur();
    await expect.poll(async () => (await vp.storage.get()).global.speedStep).toBe(0.01);
    await setting(settings, 'seekStep').fill('');
    await setting(settings, 'seekStep').blur();
    await expect.poll(async () => (await vp.storage.get()).global.seekStep).toBe(10);
  });

  test('blocked sites can be added in any form and removed', async ({ page, vp, context }) => {
    await vp.open(page, 'basic.html');
    const settings = await openSettings(context, vp);

    await settings.locator('#block-input').fill('https://www.Example.com/watch?v=1');
    await settings.locator('#block-form button[type="submit"]').click();
    await settings.locator('#block-input').fill('localhost');
    await settings.locator('#block-input').press('Enter');
    await expect.poll(async () => (await vp.storage.get()).global?.blocklist).toEqual(['example.com', 'localhost']);
    await expect(settings.locator('#blocklist li')).toHaveCount(2);
    await expect.poll(async () => (await vp.debug(page)).blocked).toBe(true);

    await settings.locator('#block-input').fill('not a site!');
    await settings.locator('#block-input').press('Enter');
    await expect(settings.locator('#block-error')).toBeVisible();
    expect((await vp.storage.get()).global.blocklist).toEqual(['example.com', 'localhost']);

    await settings.locator('#blocklist li', { hasText: 'localhost' }).locator('button').click();
    await expect.poll(async () => (await vp.storage.get()).global.blocklist).toEqual(['example.com']);
    await expect.poll(async () => (await vp.debug(page)).blocked).toBe(false);
  });

  test('lists what is saved per site, lets it be forgotten, and can reset everything', async ({ vp, context }) => {
    await vp.storage.set({
      'site:youtube.com': { speed: 1.5 },
      'site:vimeo.com': { overlayHidden: true, overlayPos: { x: 1, y: 0 } },
      global: { speedStep: 0.5, blocklist: ['example.com'] }
    });
    const settings = await openSettings(context, vp);

    await expect(settings.locator('#sites li')).toHaveCount(2);
    await expect(settings.locator('#sites li', { hasText: 'youtube.com' })).toContainText('1.50×');
    await settings.locator('#sites li', { hasText: 'youtube.com' }).locator('button').click();
    await expect.poll(() => stored(vp, 'site:youtube.com')).toBeUndefined();
    await expect(settings.locator('#sites li')).toHaveCount(1);

    // Reset asks twice and does not touch per-site data.
    await settings.locator('#reset-btn').click();
    expect((await vp.storage.get()).global.speedStep).toBe(0.5);
    await settings.locator('#reset-btn').click();
    await expect.poll(async () => (await vp.storage.get()).global.speedStep).toBe(0.1);
    expect((await vp.storage.get()).global.blocklist).toEqual([]);
    expect(await stored(vp, 'site:vimeo.com')).toEqual({ overlayHidden: true, overlayPos: { x: 1, y: 0 } });
    await expect(setting(settings, 'speedStep')).toHaveValue('0.1');
  });
});

test.describe('support link', () => {
  test('popup and settings page link to Buy Me a Coffee and open it in a new tab', async ({ page, vp, context }) => {
    // Answered locally: the test must not contact the real site.
    await context.route('https://buymeacoffee.com/**', (route) => route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<title>stub</title>'
    }));
    // A page without any media: the link does not depend on the tab.
    await vp.open(page, 'blank.html');

    const surfaces = [
      ['popup', () => openPopup(context, vp, page)],
      ['settings', () => openSettings(context, vp)]
    ];
    for (const [name, open] of surfaces) {
      const surface = await open();
      const link = surface.locator('#coffee-link');
      await expect(link, name).toBeVisible();
      await expect(link, name).toHaveText('Buy me a coffee');
      await expect(link, name).toHaveAttribute('href', 'https://buymeacoffee.com/alhparsa');
      await expect(link, name).toHaveAttribute('rel', 'noopener noreferrer');

      const [opened] = await Promise.all([context.waitForEvent('page'), link.click()]);
      await opened.waitForLoadState();
      expect(opened.url(), name).toBe('https://buymeacoffee.com/alhparsa');
      await opened.close();
      await surface.close();
    }
  });
});
