const { test, expect } = require('../support/fixtures');

// What is on top at a grid of points across the window? Returns the points
// where it is NOT something inside `playerSelector` (our own controls, which
// sit above the player on purpose, are skipped).
async function pointsNotCoveredBy(page, playerSelector) {
  return page.evaluate((selector) => {
    const player = document.querySelector(selector);
    const misses = [];
    const columns = 7;
    const rows = 6;
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        const x = Math.round((window.innerWidth - 1) * (column + 0.5) / columns);
        const y = Math.round((window.innerHeight - 1) * (row + 0.5) / rows);
        const top = document.elementsFromPoint(x, y).find((element) => element.localName !== 'velocity-player-ui');
        if (!top || !(top === player || player.contains(top))) {
          misses.push({ x, y, top: top ? `${top.localName}#${top.id}.${top.className}` : 'nothing' });
        }
      }
    }
    return misses;
  }, playerSelector);
}

// Inline styles of the player, the video and every ancestor, normalised.
function styleSnapshot(page) {
  return page.evaluate(() => {
    const snapshot = [];
    for (let element = document.getElementById('v'); element; element = element.parentElement) {
      snapshot.push({
        node: `${element.localName}#${element.id}`,
        style: element.style.cssText,
        hasStyleAttribute: element.hasAttribute('style'),
        popover: element.getAttribute('popover')
      });
    }
    return snapshot;
  });
}

test.describe('theater mode', () => {
  test('covers the whole window even when the page fights for stacking order', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);

    // Before: page furniture is visible around the player.
    expect((await pointsNotCoveredBy(page, '#player')).length).toBeGreaterThan(10);

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);

    const box = await page.locator('#player').boundingBox();
    expect(box).toEqual({ x: 0, y: 0, width: 1280, height: 800 });

    // Nothing from the page may be drawn over the video: not the later
    // siblings with a higher z-index, not the sticky header, not even a
    // fixed banner at the maximum z-index.
    expect(await pointsNotCoveredBy(page, '#player')).toEqual([]);

    // The video is letterboxed inside the window, not cropped.
    const video = await page.locator('#v').evaluate((element) => ({
      width: element.clientWidth,
      height: element.clientHeight,
      fit: getComputedStyle(element).objectFit
    }));
    expect(video).toEqual({ width: 1280, height: 800, fit: 'contain' });
    expect(await vp.badge(page)).toBe('FW');
  });

  test('Escape exits and leaves the page exactly as it was', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);
    await page.evaluate(() => window.scrollTo(0, 120));

    const before = await styleSnapshot(page);
    const boxBefore = await page.locator('#player').boundingBox();
    const overflowBefore = await page.evaluate(() => [document.documentElement.style.cssText, document.body.style.cssText]);

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe('hidden');

    await page.keyboard.press('Escape');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);

    expect(await styleSnapshot(page)).toEqual(before);
    expect(await page.locator('#player').boundingBox()).toEqual(boxBefore);
    expect(await page.evaluate(() => [document.documentElement.style.cssText, document.body.style.cssText])).toEqual(overflowBefore);
    expect(await page.evaluate(() => window.scrollY)).toBe(120);
    expect(await vp.badge(page)).not.toBe('FW');

    // Escape only belongs to us while theater mode is on.
    await vp.clearPageKeys(page);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => window.__keys.filter((key) => key.code === 'Escape').length)).toBe(1);
  });

  test('keeps inline styles the page already had, and ones it changes meanwhile', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);

    const original = await page.evaluate(() => {
      const player = document.getElementById('player');
      const element = document.getElementById('v');
      player.style.cssText = 'width: 600px; outline: 2px solid red; background-color: navy;';
      element.style.cssText = 'opacity: 0.9; width: 100%;';
      return { player: player.style.cssText, video: element.style.cssText };
    });

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);

    // A player resizing itself must not be able to shrink the theater view...
    await page.evaluate(() => {
      const player = document.getElementById('player');
      player.style.width = '500px';
      player.style.setProperty('position', 'relative');
      // ...but unrelated styles it sets while we are active are its own business.
      player.style.cursor = 'none';
    });
    await expect.poll(async () => (await page.locator('#player').boundingBox()).width).toBe(1280);

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);

    const after = await page.evaluate(() => ({
      player: document.getElementById('player').style.cssText,
      video: document.getElementById('v').style.cssText
    }));
    expect(after.player).toBe(`${original.player} cursor: none;`);
    expect(after.video).toBe(original.video);
  });

  test('the on-video controls stay usable on top of the theater view', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);

    await vp.hoverVideo(page);
    const overlay = await vp.overlay(page);
    expect(overlay.theaterActive).toBe(true);

    // The bar must be the top-most thing at its own position.
    const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName, {
      x: overlay.rects.speed.x + 5,
      y: overlay.rects.speed.y + 5
    });
    expect(hit).toBe('velocity-player-ui');

    await vp.clickBar(page, 'plus');
    await expect.poll(() => vp.rate(page)).toBe(1.1);

    await vp.clickBar(page, 'theater');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);
  });

  test('real fullscreen replaces theater mode instead of fighting it', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'fullscreen';
      button.textContent = 'Fullscreen';
      button.addEventListener('click', () => {
        document.getElementById('player').requestFullscreen().catch((error) => { window.__fullscreenError = String(error); });
      });
      document.querySelector('.controls').appendChild(button);
    });

    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);

    // The player's own fullscreen button, pressed while in theater mode.
    await page.locator('#fullscreen').click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id || null)).toBe('player');
    // Theater mode steps aside on the fullscreenchange event, a frame later.
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);
    expect(await page.locator('#player').getAttribute('popover')).toBeNull();
    expect(await page.evaluate(() => window.__fullscreenError)).toBeUndefined();
    // In fullscreen the player really is what is on screen.
    expect(await page.evaluate(() => {
      const top = document.elementsFromPoint(innerWidth / 2, innerHeight / 2).find((element) => element.localName !== 'velocity-player-ui');
      return document.getElementById('player').contains(top);
    })).toBe(true);

    await page.evaluate(() => document.exitFullscreen());
    await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
    expect((await page.locator('#player').boundingBox()).width).toBe(640);
  });
});
