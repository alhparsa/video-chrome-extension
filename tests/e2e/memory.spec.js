const { test, expect } = require('../support/fixtures');

const press = async (page, key, times) => {
  for (let i = 0; i < times; i += 1) {
    await page.keyboard.press(key);
  }
};

const stored = async (vp, key) => (await vp.storage.get())[key];

test.describe('remembered speed', () => {
  test('is saved for the site and applied again after a reload', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await press(page, 's', 5);
    await expect.poll(() => vp.rate(page)).toBe(1.5);
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });
    await expect.poll(() => vp.badge(page)).toBe('1.5×');

    await page.reload();
    await vp.ready(page);
    // Already in place before anything is played...
    await expect.poll(() => vp.rate(page)).toBe(1.5);
    // ...and still there once it is playing.
    await vp.play(page);
    await page.waitForTimeout(1200);
    expect(await vp.rate(page)).toBe(1.5);
  });

  test('carries over to the next video when the player reuses its <video> and resets the rate', async ({ page, vp }) => {
    // The player puts its own rate back when the source changes, on
    // loadedmetadata, on playing, and once more a little later.
    await vp.open(page, 'spa.html?reset=load,loadedmetadata,playing,late');
    await vp.play(page);
    await press(page, 's', 5);
    await expect.poll(() => vp.rate(page)).toBe(1.5);

    for (let round = 1; round <= 3; round += 1) {
      const loads = await page.evaluate(() => window.__loads);
      await page.locator('#next').click();
      await page.waitForFunction((before) => window.__loads > before && document.getElementById('v').currentTime > 0.3, loads);
      await page.waitForTimeout(900); // past the player's late reset
      expect(await vp.rate(page), `video ${round + 1}`).toBe(1.5);
    }
  });

  test('carries over when the player swaps in a brand new <video> element', async ({ page, vp }) => {
    await vp.open(page, 'spa.html?reset=loadedmetadata,playing,late');
    await vp.play(page);
    await press(page, 's', 7);
    await expect.poll(() => vp.rate(page)).toBe(1.7);

    for (let round = 1; round <= 2; round += 1) {
      await page.locator('#replace').click();
      await page.waitForFunction(() => document.getElementById('v').currentTime > 0.3);
      await page.waitForTimeout(900);
      expect(await vp.rate(page), `video ${round + 1}`).toBe(1.7);
    }
  });

  test('stays on its own site; "everywhere" shares it; "off" remembers nothing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await press(page, 's', 5);
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });

    // Another site is untouched.
    await vp.open(page, 'basic.html', { host: '127.0.0.1' });
    expect(await vp.rate(page)).toBe(1);

    // Everywhere: one speed for all sites.
    await vp.storage.settings({ rememberSpeed: 'global' });
    await expect.poll(async () => (await vp.debug(page)).settings.rememberSpeed).toBe('global');
    await vp.play(page);
    await press(page, 's', 2);
    await expect.poll(() => stored(vp, 'lastSpeed')).toBe(1.2);
    expect(await stored(vp, 'site:127.0.0.1')).toBeUndefined();

    await vp.open(page, 'basic.html', { host: 'site-a.localhost' });
    await expect.poll(() => vp.rate(page)).toBe(1.2);

    // Off: nothing is applied and nothing new is stored.
    await vp.storage.settings({ rememberSpeed: 'off' });
    await page.reload();
    await vp.ready(page);
    expect(await vp.rate(page)).toBe(1);
    await vp.play(page);
    await press(page, 's', 3);
    await expect.poll(() => vp.rate(page)).toBe(1.3);
    await page.waitForTimeout(500);
    expect(await stored(vp, 'lastSpeed')).toBe(1.2);
    expect(await stored(vp, 'site:site-a.localhost')).toBeUndefined();
  });

  test('www.example and example share one record', async ({ page, vp }) => {
    await vp.open(page, 'basic.html', { host: 'www.site-a.localhost' });
    await vp.play(page);
    await press(page, 's', 4);
    await expect.poll(() => stored(vp, 'site:site-a.localhost')).toEqual({ speed: 1.4 });

    await vp.open(page, 'basic.html', { host: 'site-a.localhost' });
    await expect.poll(() => vp.rate(page)).toBe(1.4);
  });

  test('going back to 1x forgets the speed; the toggle key only pauses it', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await press(page, 's', 5);
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });

    await page.keyboard.press('z');
    await expect.poll(() => vp.rate(page)).toBe(1);
    await page.waitForTimeout(500);
    expect(await stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });
    await page.keyboard.press('z');
    await expect.poll(() => vp.rate(page)).toBe(1.5);

    await page.keyboard.press('d');
    await expect.poll(() => vp.rate(page)).toBe(1);
    await expect.poll(() => stored(vp, 'site:localhost')).toBeUndefined();

    await page.reload();
    await vp.ready(page);
    await vp.play(page);
    await page.waitForTimeout(600);
    expect(await vp.rate(page)).toBe(1);
  });

  test('a speed picked in the site\'s own menu is respected for that video, without being saved', async ({ page, vp }) => {
    await vp.open(page, 'spa.html');
    await vp.play(page);
    await press(page, 's', 5);
    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });

    // Well after start-up, the user uses the player's own speed menu.
    await page.waitForTimeout(3000);
    await page.locator('#native').click();
    await page.waitForTimeout(700);
    expect(await vp.rate(page)).toBe(2);

    // Pausing and resuming must not snap it back either.
    await page.locator('#play').click();
    await page.locator('#play').click();
    await page.waitForTimeout(700);
    expect(await vp.rate(page)).toBe(2);
    expect(await stored(vp, 'site:localhost')).toEqual({ speed: 1.5 });
  });

  test('gives up cleanly against a player that locks its speed', async ({ page, vp }) => {
    await vp.open(page, 'fighter.html');
    await vp.play(page);

    await page.keyboard.press('s');
    await page.waitForTimeout(1200);

    // The player wins, without the two sides trading events forever.
    expect(await vp.rate(page)).toBe(1);
    const changes = await page.evaluate(() => window.__rateChanges);
    expect(changes).toBeLessThan(40);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__rateChanges)).toBe(changes);
    expect(await page.locator('#v').evaluate((video) => !video.paused)).toBe(true);
  });

  test('a video in an iframe is remembered under the site in the address bar', async ({ page, vp }) => {
    await vp.open(page, 'frames.html');
    await vp.ready(page, { frame: '/basic.html' });

    const frame = page.frameLocator('#player-frame');
    await frame.locator('#play').click();
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.currentTime > 0)).toBe(true);
    await press(page, 's', 3);
    await expect.poll(() => frame.locator('#v').evaluate((video) => video.playbackRate)).toBe(1.3);

    await expect.poll(() => stored(vp, 'site:localhost')).toEqual({ speed: 1.3 });
    expect(await stored(vp, 'site:127.0.0.1')).toBeUndefined();

    await page.reload();
    await vp.ready(page, { frame: '/basic.html' });
    await expect.poll(() => page.frameLocator('#player-frame').locator('#v').evaluate((video) => video.playbackRate)).toBe(1.3);
  });

  test('muted looping clips are left at their own speed', async ({ page, vp }) => {
    await vp.storage.set({ 'site:localhost': { speed: 2 } });
    await vp.open(page, 'ambient.html');
    await page.waitForFunction(() => document.getElementById('feed').readyState > 2);
    await page.waitForTimeout(500);

    expect(await vp.rate(page, '#hero')).toBe(1);
    expect(await vp.rate(page, '#gif')).toBe(1);
    // An ordinary (non-looping) video on the same page does get it.
    expect(await vp.rate(page, '#feed')).toBe(2);
  });
});
