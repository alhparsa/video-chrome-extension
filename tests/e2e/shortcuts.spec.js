const { test, expect } = require('../support/fixtures');

const isTheater = async (vp, page) => (await vp.debug(page)).theater;

// keydown events for `code` that reached the page's own bubble-phase listener.
const reachedPage = (vp, page, code) => vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code });

test.describe('keyboard shortcuts', () => {
  test('plain keys control the video being watched, and the page never sees them', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.clearPageKeys(page);

    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    expect((await vp.overlay(page)).hudText).toBe('1.10×');

    await page.keyboard.press('s');
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.3);
    await page.keyboard.press('a');
    await expect.poll(() => vp.rate(page)).toBe(1.2);

    // Z flips between 1x and the speed in use; D goes back to 1x.
    await page.keyboard.press('z');
    await expect.poll(() => vp.rate(page)).toBe(1);
    await page.keyboard.press('z');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await page.keyboard.press('d');
    await expect.poll(() => vp.rate(page)).toBe(1);

    // The site registered its hotkey listeners first (in <head>, on window,
    // capture phase) and still saw none of keydown / keypress / keyup.
    expect(await vp.pageKeys(page, {})).toEqual([]);
  });

  test('never takes a key that is held with Cmd, Ctrl, Alt or Shift', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);

    const combos = [
      ['Meta+f', 'KeyF'], ['Control+f', 'KeyF'], ['Alt+f', 'KeyF'], ['Shift+f', 'KeyF'], ['Meta+Shift+f', 'KeyF'],
      ['Meta+s', 'KeyS'], ['Meta+a', 'KeyA'], ['Meta+z', 'KeyZ'], ['Meta+x', 'KeyX'], ['Meta+p', 'KeyP'],
      ['Meta+d', 'KeyD'], ['Meta+r', 'KeyR'], ['Control+r', 'KeyR'], ['Control+s', 'KeyS'], ['Meta+v', 'KeyV'],
      ['Meta+ArrowLeft', 'ArrowLeft'], ['Alt+ArrowRight', 'ArrowRight'], ['Meta+Comma', 'Comma']
    ];

    for (const [combo, code] of combos) {
      await vp.clearPageKeys(page);
      const timeBefore = await page.locator('#v').evaluate((video) => video.currentTime);
      await page.keyboard.press(combo);

      const seen = await reachedPage(vp, page, code);
      expect(seen, `${combo} must reach the page`).toHaveLength(1);
      expect(seen[0].prevented, `${combo} must not be cancelled`).toBe(false);
      expect(await vp.rate(page), `${combo} must not change the speed`).toBe(1);
      expect(await isTheater(vp, page), `${combo} must not toggle theater mode`).toBe(false);
      expect(await page.evaluate(() => !!document.pictureInPictureElement)).toBe(false);
      const timeAfter = await page.locator('#v').evaluate((video) => video.currentTime);
      expect(Math.abs(timeAfter - timeBefore), `${combo} must not seek`).toBeLessThan(2);
    }
    expect((await vp.debug(page)).media[0].abLoop).toEqual({ start: null, end: null });
  });

  test('does nothing while the user is typing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const typed = 'sadzfxrpvqw';

    for (const selector of ['#text', '#search', '#area']) {
      await page.locator(selector).click();
      await page.keyboard.type(typed);
      await page.keyboard.press('ArrowLeft');
      await expect(page.locator(selector)).toHaveValue(typed);
    }

    await page.locator('#editable').click();
    await page.keyboard.press('End');
    await page.keyboard.type(typed);
    await expect(page.locator('#editable')).toHaveText(`editable${typed}`);

    // An input inside a shadow root: document.activeElement is only the host.
    const inner = page.locator('#shadow-host').locator('#inner');
    await inner.click();
    await page.keyboard.type(typed);
    await expect(inner).toHaveValue(typed);

    // A custom editor that only declares itself through ARIA.
    await page.locator('#rolebox').focus();
    await vp.clearPageKeys(page);
    await page.keyboard.type('sf');
    expect(await reachedPage(vp, page, 'KeyS')).toHaveLength(1);
    expect(await reachedPage(vp, page, 'KeyF')).toHaveLength(1);

    // A <select> uses letters for type-ahead.
    await page.locator('#select').focus();
    await page.keyboard.press('t');
    await page.keyboard.press('s');

    expect(await vp.rate(page)).toBe(1);
    expect(await isTheater(vp, page)).toBe(false);
    expect((await vp.debug(page)).media[0].abLoop).toEqual({ start: null, end: null });

    // Leaving the field brings the shortcuts back.
    await page.mouse.click(5, 300);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
  });

  test('controls that use the arrow keys keep them, but letters still work there', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);

    // A slider (many players use <input type=range> for the seek bar).
    await page.locator('#range').focus();
    const time = await page.locator('#v').evaluate((video) => video.currentTime);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#range')).toHaveValue('51');
    expect(await page.locator('#v').evaluate((video) => video.currentTime) - time).toBeLessThan(2);

    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);

    // A focused button: Space and Enter are its own, everything else is ours.
    await page.locator('#plain-button').focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => await page.locator('#v').evaluate((video) => video.currentTime) - time).toBeGreaterThan(8);
    await page.keyboard.press('a');
    await expect.poll(() => vp.rate(page)).toBe(1);
  });

  test('holding a key repeats speed and seek, but not toggles', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.clearPageKeys(page);

    await page.keyboard.down('s');
    await page.keyboard.down('s'); // auto-repeat
    await page.keyboard.down('s');
    await page.keyboard.up('s');
    await expect.poll(() => vp.rate(page)).toBe(1.3);

    await page.keyboard.down('f');
    await page.keyboard.down('f');
    await page.keyboard.down('f');
    await page.keyboard.up('f');
    expect(await isTheater(vp, page)).toBe(true);

    await page.keyboard.down('r');
    await page.keyboard.down('r');
    await page.keyboard.up('r');
    const loop = (await vp.debug(page)).media[0].abLoop;
    expect(loop.start).not.toBeNull();
    expect(loop.end).toBeNull();

    // Repeats of a consumed key are still ours; the page saw nothing at all.
    expect(await vp.pageKeys(page, {})).toEqual([]);
  });

  test('leaves the keyboard alone when nothing is being watched', async ({ page, vp }) => {
    await vp.open(page, 'ambient.html');
    // A looping hero background, a GIF-style clip, a small muted autoplaying
    // feed video and a preloaded sound: all present, none of them "watched".
    await page.waitForFunction(() => !document.getElementById('hero').paused && !document.getElementById('feed').paused);
    await page.mouse.click(1200, 760); // empty page area
    await vp.clearPageKeys(page);

    for (const key of ['s', 'a', 'd', 'z', 'f', 'p', 'x', 'r', 'v', 'q', 'ArrowRight', 'Comma']) {
      await page.keyboard.press(key);
    }

    const seen = await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble' });
    expect(seen).toHaveLength(12);
    expect(seen.every((entry) => entry.prevented === false)).toBe(true);
    for (const id of ['hero', 'gif', 'feed', 'ping']) {
      expect(await vp.rate(page, `#${id}`)).toBe(1);
    }
    expect(await isTheater(vp, page)).toBe(false);
    expect((await vp.debug(page)).hasTarget).toBe(false);

    // Clicking a video is how the user says "this one".
    await page.locator('#feed').click();
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page, '#feed')).toBe(1.1);
    expect(await vp.rate(page, '#hero')).toBe(1);
  });

  test('acts on the video that is playing with sound when there are several', async ({ page, vp }) => {
    await vp.open(page, 'multi.html');
    await page.locator('#play2').click();
    await page.waitForFunction(() => document.getElementById('v2').currentTime > 0);

    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page, '#v2')).toBe(1.1);
    expect(await vp.rate(page, '#v1')).toBe(1);
    expect(await vp.rate(page, '#v3')).toBe(1);

    // Start another one: the most recently started wins.
    await page.locator('#play3').scrollIntoViewIfNeeded();
    await page.locator('#play3').click();
    // (The browser delivers "play" a few milliseconds after playback starts.)
    await expect.poll(async () => (await vp.debug(page)).targetId).toBe('v3');
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page, '#v3')).toBe(1.1);
    expect(await vp.rate(page, '#v2')).toBe(1.1);

    // Pausing it hands the keys back to the one still playing.
    await page.locator('#play3').click();
    await expect.poll(async () => (await vp.debug(page)).targetId).toBe('v2');
    await page.keyboard.press('a');
    await expect.poll(() => vp.rate(page, '#v2')).toBe(1);
    expect(await vp.rate(page, '#v3')).toBe(1.1);
  });

  test('finds videos inside open, closed and nested shadow roots', async ({ page, vp }) => {
    await vp.open(page, 'shadow.html');
    const media = (name) => page.evaluate((key) => window.__media(key), name);

    await page.locator('#play-open').click();
    await page.waitForFunction(() => window.__media('open').time > 0);
    await page.keyboard.press('s');
    await expect.poll(async () => (await media('open')).rate).toBe(1.1);

    await page.locator('#play-open').click(); // pause it
    await page.locator('#play-closed').click();
    await page.waitForFunction(() => window.__media('closed').time > 0);
    await page.keyboard.press('s');
    await page.keyboard.press('s');
    await expect.poll(async () => (await media('closed')).rate).toBe(1.2);
    expect((await media('open')).rate).toBe(1.1);

    // Added after load, inside a shadow root inside a shadow root.
    await page.locator('#add-nested').click();
    await page.locator('#play-closed').click(); // pause it
    await page.locator('#play-nested').click();
    await page.waitForFunction(() => window.__media('nested').time > 0);
    // It appeared after 1.2x was chosen on this site, so it starts there.
    expect((await media('nested')).rate).toBe(1.2);
    await page.keyboard.press('s');
    await expect.poll(async () => (await media('nested')).rate).toBe(1.3);
  });

  test('remapped, modified and unassigned shortcuts take effect in open tabs', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);

    await vp.storage.settings({ shortcuts: { speedUp: 'KeyE', speedDown: 'Shift+KeyE', resetSpeed: '' } });
    await expect.poll(async () => (await vp.debug(page)).settings.shortcuts.speedUp).toBe('KeyE');

    await page.keyboard.press('e');
    await page.keyboard.press('e');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await page.keyboard.press('Shift+e');
    await expect.poll(() => vp.rate(page)).toBe(1.1);

    // The old keys are free again and go to the page.
    await vp.clearPageKeys(page);
    await page.keyboard.press('s');
    await page.keyboard.press('d');
    expect(await reachedPage(vp, page, 'KeyS')).toHaveLength(1);
    expect(await reachedPage(vp, page, 'KeyD')).toHaveLength(1);
    expect(await vp.rate(page)).toBe(1.1);

    // Untouched shortcuts keep their defaults.
    await page.keyboard.press('z');
    await expect.poll(() => vp.rate(page)).toBe(1);
  });

  test('turning a feature off frees its keys', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.storage.settings({ speedEnabled: false, fullWindowEnabled: false });
    await expect.poll(async () => (await vp.debug(page)).settings.speedEnabled).toBe(false);
    await vp.clearPageKeys(page);

    for (const key of ['s', 'a', 'd', 'z', 'f']) {
      await page.keyboard.press(key);
    }
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble' })).toHaveLength(5);
    expect(await vp.rate(page)).toBe(1);
    expect(await isTheater(vp, page)).toBe(false);

    // Seeking is not part of either feature.
    const time = await page.locator('#v').evaluate((video) => video.currentTime);
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => await page.locator('#v').evaluate((video) => video.currentTime) - time).toBeGreaterThan(8);
  });
});
