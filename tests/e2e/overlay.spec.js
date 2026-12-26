const { test, expect } = require('../support/fixtures');

const stored = async (vp, key) => (await vp.storage.get())[key];

// Moves the pointer onto a video without asserting anything about the bar.
async function pointAt(page, selector = '#v') {
  const box = await page.locator(selector).boundingBox();
  await page.mouse.move(box.x + box.width / 2 - 15, box.y + box.height / 2);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
}

const barState = async (vp, page) => {
  const overlay = await vp.overlay(page);
  return overlay ? { mode: overlay.mode, shown: overlay.shown } : { mode: 'hidden', shown: false };
};

test.describe('on-video controls', () => {
  test('appear on hover and work without disturbing the page\'s own player', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    // The pointer has just left the player (it clicked Play); the bar goes away.
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'hidden', shown: false });

    await vp.hoverVideo(page);
    let overlay = await vp.overlay(page);
    expect(overlay.mode).toBe('full');
    expect(overlay.speedText).toBe('1.00×');

    // Default spot: top-left corner of the video, inside it.
    const box = await page.locator('#v').boundingBox();
    expect(overlay.x).toBe(Math.round(box.x + 10));
    expect(overlay.y).toBe(Math.round(box.y + 10));

    const clicksBefore = await page.evaluate(() => window.__playerClicks);
    const focusBefore = await page.evaluate(() => document.activeElement.id);

    await vp.clickBar(page, 'plus');
    await vp.clickBar(page, 'plus');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    await expect.poll(async () => (await vp.overlay(page)).speedText).toBe('1.20×');
    await vp.clickBar(page, 'minus');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await vp.clickBar(page, 'speed');
    await expect.poll(() => vp.rate(page)).toBe(1);

    // None of that toggled play, reached the player's click handler, or
    // stole keyboard focus from the page.
    expect(await page.evaluate(() => window.__playerClicks)).toBe(clicksBefore);
    expect(await page.locator('#v').evaluate((video) => video.paused)).toBe(false);
    expect(await page.evaluate(() => document.activeElement.id)).toBe(focusBefore);

    await vp.clickBar(page, 'theater');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
    await vp.clickBar(page, 'theater');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);
  });

  test('hide when the pointer rests or leaves; a speed badge stays while not at 1x', async ({ page, vp }) => {
    await vp.storage.settings({ overlayTimeout: 600 });
    await vp.open(page, 'basic.html');
    await vp.play(page);

    await vp.hoverVideo(page);
    // Pointer still over the video, but not moving.
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'hidden', shown: false });

    await page.keyboard.press('s');
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'badge', shown: true });
    const badge = await vp.overlay(page);
    expect(badge.speedText).toBe('1.10×');
    expect(badge.rects.plus.width).toBe(0);

    await vp.hoverVideo(page);
    const full = await vp.overlay(page);
    expect(full.mode).toBe('full');
    expect(full.width).toBeGreaterThan(badge.width);

    // Pointer leaves the video.
    await page.mouse.move(1100, 700);
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'badge', shown: true });

    await page.keyboard.press('d');
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'hidden', shown: false });

    // The badge is optional.
    await vp.storage.settings({ overlayBadge: false });
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await page.waitForTimeout(300);
    expect(await barState(vp, page)).toEqual({ mode: 'hidden', shown: false });
  });

  test('can be dragged anywhere on the video and stay there', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.hoverVideo(page);

    const box = await page.locator('#v').boundingBox();
    let overlay = await vp.overlay(page);
    const grip = overlay.rects.grip;

    // Drag by the grip to the bottom-right corner.
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 20, box.y + box.height - 20, { steps: 10 });
    await page.mouse.up();

    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ overlayPos: { x: 1, y: 1 } });
    overlay = await vp.overlay(page);
    expect(overlay.shown).toBe(true);
    expect(overlay.x + overlay.width).toBe(Math.round(box.x + box.width - 10));
    expect(overlay.y + overlay.height).toBe(Math.round(box.y + box.height - 10));

    // Dragging is not clicking.
    expect(await vp.rate(page)).toBe(1);
    expect((await vp.debug(page)).theater).toBe(false);
    expect(await page.locator('#v').evaluate((video) => video.paused)).toBe(false);

    // Dragging by a button works too, and still does not press it.
    const speed = overlay.rects.speed;
    await page.mouse.move(speed.x + speed.width / 2, speed.y + speed.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 30, { steps: 10 });
    await page.mouse.up();
    await expect.poll(async () => (await stored(vp, 'site:localhost')).overlayPos.y).toBe(0);
    const saved = (await stored(vp, 'site:localhost')).overlayPos;
    expect(saved.x).toBeGreaterThan(0.3);
    expect(saved.x).toBeLessThan(0.7);
    expect(await vp.rate(page)).toBe(1);

    // Same place after a reload.
    const before = await vp.overlay(page);
    await page.reload();
    await vp.ready(page);
    await vp.play(page);
    await vp.hoverVideo(page);
    const after = await vp.overlay(page);
    expect(after.x).toBe(before.x);
    expect(after.y).toBe(before.y);

    // Double-clicking the grip puts it back.
    await page.mouse.dblclick(after.rects.grip.x + 5, after.rects.grip.y + 10);
    await expect.poll(() => stored(vp, 'site:localhost')).toBeUndefined();
    await expect.poll(async () => (await vp.overlay(page)).x).toBe(Math.round(box.x + 10));
  });

  test('the × hides them on this site only, and the shortcut brings them back', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.hoverVideo(page);

    await vp.clickBar(page, 'close');
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ overlayHidden: true });
    const overlay = await vp.overlay(page);
    expect(overlay.shown).toBe(false);
    expect(overlay.hudText).toContain('hidden on localhost');
    expect(overlay.hudText).toContain('Press V');

    await pointAt(page);
    await page.waitForTimeout(300);
    expect((await barState(vp, page)).shown).toBe(false);

    // Shortcuts still work, and no badge appears.
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.1);
    await page.waitForTimeout(300);
    expect((await barState(vp, page)).shown).toBe(false);

    // Other sites are unaffected.
    const other = await page.context().newPage();
    await vp.open(other, 'basic.html', { host: '127.0.0.1' });
    await vp.play(other);
    await vp.hoverVideo(other);
    await other.close();

    await page.bringToFront();
    await page.keyboard.press('v');
    await expect.poll(async () => (await stored(vp, 'site:localhost')).overlayHidden).toBeUndefined();
    await vp.hoverVideo(page);
  });

  test('can be turned off everywhere, independently of key confirmations', async ({ page, vp }) => {
    await vp.storage.settings({ overlayEnabled: false });
    await vp.open(page, 'basic.html');
    await vp.play(page);

    await pointAt(page);
    await page.waitForTimeout(400);
    expect((await barState(vp, page)).shown).toBe(false);

    // The confirmation flash is a separate setting and still shows.
    await page.keyboard.press('s');
    await expect.poll(async () => (await vp.overlay(page))?.hudText).toBe('1.10×');
    expect((await barState(vp, page)).shown).toBe(false);

    // With the bar off globally, its shortcut is not taken from the page.
    await vp.clearPageKeys(page);
    await page.keyboard.press('v');
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code: 'KeyV' })).toHaveLength(1);

    await vp.storage.settings({ hudEnabled: false });
    await expect.poll(async () => (await vp.debug(page)).settings.hudEnabled).toBe(false);
    await page.waitForTimeout(1300); // let the previous flash fade
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(1.2);
    expect((await vp.overlay(page)).hudText).toBe('');

    // Back on, without reloading the page.
    await vp.storage.settings({ overlayEnabled: true });
    await vp.hoverVideo(page);
  });

  test('follow the video while the page scrolls and vanish when it is off screen', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'badge', shown: true });

    const expectedY = async () => {
      const box = await page.locator('#v').boundingBox();
      return Math.round(Math.max(box.y, 0) + 10);
    };
    expect((await vp.overlay(page)).y).toBe(await expectedY());

    await page.evaluate(() => window.scrollBy(0, 40));
    await expect.poll(async () => (await vp.overlay(page)).y - (await expectedY())).toBe(0);

    // Partly scrolled out: the badge sticks to the visible part.
    await page.evaluate(() => window.scrollBy(0, 160));
    await expect.poll(async () => (await vp.overlay(page)).y).toBe(10);
    expect((await vp.overlay(page)).shown).toBe(true);

    await page.evaluate(() => window.scrollTo(0, 1500));
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(false);

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(true);
    expect((await vp.overlay(page)).y).toBe(await expectedY());
  });

  test('do not sit on top of something that covers the video', async ({ page, vp }) => {
    await vp.open(page, 'stacking.html');
    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => barState(vp, page)).toEqual({ mode: 'badge', shown: true });

    // Scroll the top of the video under the sticky header.
    await page.evaluate(() => window.scrollTo(0, 40));
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(false);
    expect((await vp.overlay(page)).occluded).toBe(true);

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(true);
  });

  test('one bar per page, on whichever video the pointer is over; tiny videos get none', async ({ page, vp }) => {
    await vp.open(page, 'multi.html');

    for (const id of ['v1', 'v2']) {
      await vp.hoverVideo(page, `#${id}`);
      const box = await page.locator(`#${id}`).boundingBox();
      const overlay = await vp.overlay(page);
      expect(overlay.x).toBe(Math.round(box.x + 10));
      expect(overlay.y).toBe(Math.round(box.y + 10));
    }
    expect(await page.locator('velocity-player-ui').count()).toBe(1);

    // The bar acts on the video it is attached to, played or not.
    await vp.clickBar(page, 'plus');
    await expect.poll(() => vp.rate(page, '#v2')).toBe(1.1);
    expect(await vp.rate(page, '#v1')).toBe(1);

    await page.locator('#tiny').scrollIntoViewIfNeeded();
    await pointAt(page, '#tiny');
    await page.waitForTimeout(500);
    const state = await vp.overlay(page);
    // Either gone, or still the badge on v2: never attached to the tiny one.
    const tiny = await page.locator('#tiny').boundingBox();
    const onTiny = state.shown && state.x >= tiny.x && state.x <= tiny.x + tiny.width && state.y >= tiny.y && state.y <= tiny.y + tiny.height;
    expect(onTiny).toBe(false);
  });

  test('start where the default position setting says', async ({ page, vp }) => {
    await vp.storage.settings({ overlayPos: { x: 1, y: 0 } });
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.hoverVideo(page);

    const box = await page.locator('#v').boundingBox();
    const overlay = await vp.overlay(page);
    expect(overlay.x + overlay.width).toBe(Math.round(box.x + box.width - 10));
    expect(overlay.y).toBe(Math.round(box.y + 10));
  });
});
