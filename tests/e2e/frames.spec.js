const { test, expect } = require('../support/fixtures');

const FRAME = { frame: '/basic.html' };

async function openEmbedded(page, vp, query = '') {
  await vp.open(page, `frames.html${query}`);
  await vp.ready(page, FRAME);
}

// The player frame, however deeply it is nested.
function playerFrame(page, nested = false) {
  const outer = page.frameLocator('#player-frame');
  return nested ? outer.frameLocator('#inner-frame') : outer;
}

async function startVideo(page, nested = false) {
  const frame = playerFrame(page, nested);
  await frame.locator('#play').click();
  await expect.poll(() => frame.locator('#v').evaluate((video) => !video.paused && video.currentTime > 0)).toBe(true);
}

const frameRate = (page, nested = false) => playerFrame(page, nested).locator('#v').evaluate((video) => video.playbackRate);

// Where is the top-most element at each sample point? Returns points not
// covered by `selector` in the top document.
function uncovered(page, selector) {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    const misses = [];
    for (let row = 0; row < 5; row += 1) {
      for (let column = 0; column < 5; column += 1) {
        const x = Math.round((window.innerWidth - 1) * (column + 0.5) / 5);
        const y = Math.round((window.innerHeight - 1) * (row + 0.5) / 5);
        if (document.elementFromPoint(x, y) !== element) {
          misses.push(`${x},${y}`);
        }
      }
    }
    return misses;
  }, selector);
}

test.describe('videos inside iframes', () => {
  test('keys pressed in the page control the video in a cross-origin iframe', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    await startVideo(page);

    // Focus goes back to the parent page, as when the user clicks next to the player.
    await page.locator('#button').click();
    await page.locator('#button').blur();
    await expect.poll(async () => (await vp.debug(page)).tab.primaryFrameId).not.toBeNull();
    await vp.clearPageKeys(page);

    await page.keyboard.press('s');
    await page.keyboard.press('s');
    await expect.poll(() => frameRate(page)).toBe(1.2);
    await page.keyboard.press('a');
    await expect.poll(() => frameRate(page)).toBe(1.1);

    // Taken from the parent page, exactly like a local shortcut.
    expect(await vp.pageKeys(page, {})).toEqual([]);

    // Modifier combos and typing are still left alone here.
    await page.keyboard.press('Meta+f');
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code: 'KeyF' })).toHaveLength(1);
    await page.locator('#text').click();
    await page.keyboard.type('sass');
    await expect(page.locator('#text')).toHaveValue('sass');
    expect(await frameRate(page)).toBe(1.1);
    await expect.poll(() => vp.badge(page)).toBe('1.1×');
  });

  test('keys pressed in an unrelated iframe reach the video too', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    await startVideo(page);

    const other = page.frameLocator('#other-frame');
    await other.locator('#button').click();
    await other.locator('#button').blur();
    await expect.poll(async () => (await vp.debug(page, { frame: '/blank.html' })).tab.primaryFrameId).not.toBeNull();

    await page.keyboard.press('s');
    await expect.poll(() => frameRate(page)).toBe(1.1);

    await other.locator('#text').click();
    await page.keyboard.type('ss');
    await expect(other.locator('#text')).toHaveValue('ss');
    expect(await frameRate(page)).toBe(1.1);
  });

  test('nothing is taken from the page before the embedded video is played', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    await page.locator('#button').click();
    await page.locator('#button').blur();
    await page.waitForTimeout(400);
    await vp.clearPageKeys(page);

    // The embedded player is big enough to count as the page's main video,
    // so its keys work straight away...
    await page.keyboard.press('s');
    await expect.poll(() => frameRate(page)).toBe(1.1);

    // ...but a blocked site frees them again.
    await vp.storage.settings({ blocklist: ['localhost'] });
    await expect.poll(async () => (await vp.debug(page)).blocked).toBe(true);
    await vp.clearPageKeys(page);
    await page.keyboard.press('s');
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code: 'KeyS' })).toHaveLength(1);
    expect(await frameRate(page)).toBe(1.1);
  });

  test('theater mode stretches the iframe over the window and Escape undoes it from either side', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    await startVideo(page);
    const before = await page.locator('#player-frame').boundingBox();
    const styleBefore = await page.locator('#player-frame').getAttribute('style');
    expect((await uncovered(page, '#player-frame')).length).toBeGreaterThan(5);

    // Focus is inside the player frame here.
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page, FRAME)).theater).toBe(true);
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
    expect(await page.locator('#player-frame').boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
    expect(await uncovered(page, '#player-frame')).toEqual([]);

    // Inside, the player fills the (now window-sized) frame.
    const inner = await playerFrame(page).locator('#player').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return [rect.left, rect.top, rect.width, rect.height, window.innerWidth, window.innerHeight];
    });
    expect(inner).toEqual([0, 0, 1280, 800, 1280, 800]);
    expect(await vp.badge(page)).toBe('FW');

    // Escape pressed inside the frame.
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(false);
    expect((await vp.debug(page, FRAME)).theater).toBe(false);
    expect(await page.locator('#player-frame').boundingBox()).toEqual(before);
    expect(await page.locator('#player-frame').getAttribute('style')).toBe(styleBefore);
    expect(await page.locator('#player-frame').getAttribute('popover')).toBeNull();

    // Again, this time driven entirely from the parent page.
    await page.locator('#button').click();
    await page.locator('#button').blur();
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
    await expect.poll(async () => (await vp.debug(page)).tab.theaterFrameId).not.toBeNull();
    await page.evaluate(() => window.focus());
    await page.keyboard.press('Escape');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(false);
    await expect.poll(async () => (await vp.debug(page, FRAME)).theater).toBe(false);
    expect(await page.locator('#player-frame').boundingBox()).toEqual(before);
  });

  test('theater mode works through two levels of nested frames', async ({ page, vp }) => {
    await openEmbedded(page, vp, '?nested');
    await startVideo(page, true);
    const before = await page.locator('#player-frame').boundingBox();

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);
    await expect.poll(async () => (await vp.debug(page, { frame: '/frames-middle.html' })).expandedFrame).toBe(true);

    expect(await page.locator('#player-frame').boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
    const size = await playerFrame(page, true).locator('#player').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return [rect.width, rect.height];
    });
    expect(size).toEqual([1280, 800]);

    await page.keyboard.press('Escape');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(false);
    await expect.poll(async () => (await vp.debug(page, { frame: '/frames-middle.html' })).expandedFrame).toBe(false);
    expect(await page.locator('#player-frame').boundingBox()).toEqual(before);
  });

  test('a page cannot make the extension stretch an iframe by posting messages', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    const before = await page.locator('#player-frame').boundingBox();

    // What a hostile embedded page could try: guess the message shape.
    await playerFrame(page).locator('body').evaluate(() => {
      window.parent.postMessage({ velocityPlayerFrame: 'a'.repeat(32) }, '*');
      window.parent.postMessage({ velocityPlayerFrame: '0123456789abcdef0123456789abcdef' }, '*');
    });
    await page.waitForTimeout(500);

    expect((await vp.debug(page)).expandedFrame).toBe(false);
    expect(await page.locator('#player-frame').boundingBox()).toEqual(before);
  });

  test('if the embedded page goes away while expanded, the parent page recovers', async ({ page, vp }) => {
    await openEmbedded(page, vp);
    await startVideo(page);
    const before = await page.locator('#player-frame').boundingBox();

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(true);

    // The frame navigates to another document without telling anyone.
    await page.locator('#player-frame').evaluate((frame, port) => {
      frame.src = `http://site-c.localhost:${port}/blank.html`;
    }, new URL(page.url()).port);

    await expect.poll(async () => (await vp.debug(page)).expandedFrame).toBe(false);
    expect(await page.locator('#player-frame').boundingBox()).toEqual(before);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).not.toBe('hidden');
    await expect.poll(() => vp.badge(page)).toBe('');
  });
});
