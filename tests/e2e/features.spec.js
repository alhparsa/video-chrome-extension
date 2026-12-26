const fs = require('node:fs');
const { test, expect } = require('../support/fixtures');

const time = (page, selector = '#v') => page.locator(selector).evaluate((media) => media.currentTime);
const hud = async (vp, page) => (await vp.overlay(page))?.hudText ?? '';

test.describe('seeking, stepping and looping', () => {
  test('arrow keys skip by the configured number of seconds', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.locator('#v').evaluate((video) => { video.pause(); video.currentTime = 12; });
    await page.mouse.move(4, 4);

    await page.keyboard.press('ArrowRight');
    await expect.poll(() => time(page)).toBe(22);
    expect(await hud(vp, page)).toBe('+10s  ·  0:22');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => time(page)).toBe(2);

    // Clamped to the start and the end.
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => time(page)).toBe(0);
    await page.locator('#v').evaluate((video) => { video.currentTime = video.duration - 3; });
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => page.locator('#v').evaluate((video) => video.duration - video.currentTime)).toBeLessThan(0.1);

    await vp.storage.settings({ seekStep: 4 });
    await expect.poll(async () => (await vp.debug(page)).settings.seekStep).toBe(4);
    await page.locator('#v').evaluate((video) => { video.currentTime = 10; });
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => time(page)).toBe(14);
  });

  test('comma and period step one frame at a time and pause playback', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);

    await page.keyboard.press('Period');
    expect(await page.locator('#v').evaluate((video) => video.paused)).toBe(true);
    const start = await time(page);

    await page.keyboard.press('Period');
    await page.keyboard.press('Period');
    await expect.poll(async () => (await time(page)) - start).toBeCloseTo(2 / 30, 3);
    await page.keyboard.press('Comma');
    await expect.poll(async () => (await time(page)) - start).toBeCloseTo(1 / 30, 3);
  });

  test('R marks a loop start, then an end, then clears the loop', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    const setTime = (value) => page.locator('#v').evaluate((video, t) => { video.currentTime = t; }, value);
    const loop = async () => (await vp.debug(page)).media[0].abLoop;

    await setTime(5);
    await page.keyboard.press('r');
    expect((await loop()).start).toBeCloseTo(5, 0);
    expect(await hud(vp, page)).toBe('Loop start  0:05');

    await setTime(6.5);
    await page.keyboard.press('r');
    const marks = await loop();
    expect(marks.start).toBeCloseTo(5, 0);
    expect(marks.end).toBeCloseTo(6.5, 0);
    expect(await hud(vp, page)).toBe('Looping  0:05 – 0:06');

    // Watch it for a while: playback stays inside the loop and wraps around.
    const samples = [];
    for (let i = 0; i < 16; i += 1) {
      await page.waitForTimeout(200);
      samples.push(await time(page));
    }
    expect(Math.min(...samples)).toBeGreaterThan(4.8);
    expect(Math.max(...samples)).toBeLessThan(7.1);
    expect(samples.some((value, index) => index > 0 && value < samples[index - 1])).toBe(true);

    await page.keyboard.press('r');
    expect(await loop()).toEqual({ start: null, end: null });
    expect(await hud(vp, page)).toBe('Loop off');
    const afterClear = await time(page);
    await expect.poll(() => time(page), { timeout: 8000 }).toBeGreaterThan(Math.max(afterClear, 7.3));
  });
});

test.describe('screenshot, picture in picture and volume boost', () => {
  test('X saves the current frame as a PNG named after the page and time', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await page.locator('#v').evaluate((video) => { video.pause(); video.currentTime = 23; });
    await expect.poll(() => page.locator('#v').evaluate((video) => video.seeking)).toBe(false);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.keyboard.press('x')
    ]);
    expect(download.suggestedFilename()).toBe('Basic player @ 0-23.png');

    const file = fs.readFileSync(await download.path());
    expect(file.subarray(1, 4).toString('latin1')).toBe('PNG');
    // IHDR: width and height are the video's real resolution.
    expect([file.readUInt32BE(16), file.readUInt32BE(20)]).toEqual([640, 360]);
    await expect.poll(() => hud(vp, page)).toBe('Screenshot saved');
  });

  test('P opens and closes picture in picture', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    test.skip(!(await page.evaluate(() => document.pictureInPictureEnabled)), 'Picture in picture is not available in this browser build');

    await page.keyboard.press('p');
    await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.id || null)).toBe('v');
    await page.keyboard.press('p');
    await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.id || null)).toBeNull();

    // A site that tries to forbid it does not get to overrule the user.
    await page.locator('#v').evaluate((video) => { video.disablePictureInPicture = true; });
    await page.keyboard.press('p');
    await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.id || null)).toBe('v');
  });

  test('Q and W take the volume from 0% up to a 400% boost', async ({ page, vp }) => {
    await vp.open(page, 'audio.html');
    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('a').currentTime > 0);
    const level = async () => (await vp.debug(page)).media[0].level;
    const elementVolume = () => page.locator('#a').evaluate((audio) => audio.volume);
    const press = async (key, times) => {
      for (let i = 0; i < times; i += 1) {
        await page.keyboard.press(key);
      }
    };

    // Down from 100%: the element's own volume, in 10% steps, all the way to silent.
    await page.keyboard.press('w');
    await expect.poll(level).toBe(0.9);
    expect(await hud(vp, page)).toBe('Volume 90%');
    expect(await elementVolume()).toBeCloseTo(0.9, 5);
    await press('w', 9);
    await expect.poll(level).toBe(0);
    expect(await hud(vp, page)).toBe('Volume 0%');
    expect(await elementVolume()).toBe(0);
    await page.keyboard.press('w');
    await page.waitForTimeout(150);
    expect(await level()).toBe(0);
    // No audio routing was needed for any of that.
    expect((await vp.debug(page)).media[0].boost).toBe(1);

    // Back up to 100%, then into the boost in 25% steps.
    await press('q', 10);
    await expect.poll(level).toBe(1);
    expect(await elementVolume()).toBe(1);
    await page.keyboard.press('q');
    await expect.poll(level).toBe(1.25);
    expect(await hud(vp, page)).toBe('Volume 125%');
    await press('q', 11);
    await expect.poll(level).toBe(4);
    await page.keyboard.press('q');
    await page.waitForTimeout(150);
    expect(await level()).toBe(4);

    // And down through 100% again.
    await press('w', 12);
    await expect.poll(level).toBe(1);
    await page.keyboard.press('w');
    await expect.poll(level).toBe(0.9);

    // Still playing, and the "this site blocks audio processing" check that
    // runs after a boost stayed quiet.
    await page.waitForTimeout(1800);
    expect(await page.locator('#a').evaluate((audio) => !audio.paused)).toBe(true);
    expect(await hud(vp, page)).not.toContain('Reload');
  });

  test('turning the volume up on muted media unmutes it at the level it had', async ({ page, vp }) => {
    await vp.open(page, 'audio.html');
    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('a').currentTime > 0);
    await page.locator('#a').evaluate((audio) => { audio.volume = 0.6; audio.muted = true; });

    await page.keyboard.press('q');
    await expect.poll(() => page.locator('#a').evaluate((audio) => audio.muted)).toBe(false);
    expect(await page.locator('#a').evaluate((audio) => audio.volume)).toBeCloseTo(0.6, 5);
    expect(await hud(vp, page)).toBe('Volume 60%');
  });

  test('volume boost refuses media it would silence, but turning it down still works', async ({ page, vp }) => {
    // Cross-origin audio served without CORS: routing it through Web Audio
    // would mute it for the rest of the page's life.
    await vp.open(page, 'audio.html?foreign');
    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('a').currentTime > 0);

    await page.keyboard.press('q');
    await expect.poll(() => hud(vp, page)).toBe('Volume boost is not available for this media');
    expect((await vp.debug(page)).media[0].boost).toBe(1);
    expect(await page.locator('#a').evaluate((audio) => !audio.paused && !audio.muted && audio.volume === 1)).toBe(true);

    // Below 100% needs no audio routing, so it works here too.
    await page.keyboard.press('w');
    await page.keyboard.press('w');
    await expect.poll(async () => (await vp.debug(page)).media[0].level).toBe(0.8);
    expect(await hud(vp, page)).toBe('Volume 80%');
  });
});

test.describe('toolbar badge and blocked sites', () => {
  test('the badge follows the tab', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await expect.poll(() => vp.badge(page)).toBe('▶');

    await vp.play(page);
    await page.keyboard.press('s');
    await expect.poll(() => vp.badge(page)).toBe('1.1×');

    await vp.storage.settings({ speedStep: 0.15 });
    await expect.poll(async () => (await vp.debug(page)).settings.speedStep).toBe(0.15);
    await page.keyboard.press('s');
    await expect.poll(() => vp.badge(page)).toBe('1.25');

    await page.keyboard.press('f');
    await expect.poll(() => vp.badge(page)).toBe('FW');
    await page.keyboard.press('Escape');
    await expect.poll(() => vp.badge(page)).toBe('1.25');

    // A page without media clears it.
    await vp.open(page, 'blank.html');
    await expect.poll(() => vp.badge(page)).toBe('');
  });

  test('a blocked site is left completely alone, and unblocking takes effect live', async ({ page, vp }) => {
    await vp.storage.set({ global: { blocklist: ['localhost'] }, 'site:localhost': { speed: 2 } });
    await vp.open(page, 'basic.html');
    await page.locator('#play').click();
    await page.waitForFunction(() => document.getElementById('v').currentTime > 0);
    await page.mouse.move(4, 4);

    const state = await vp.debug(page);
    expect(state.blocked).toBe(true);
    expect(state.active).toBe(false);
    await expect.poll(() => vp.badge(page)).toBe('OFF');

    // No remembered speed, no shortcuts, no controls.
    expect(await vp.rate(page)).toBe(1);
    await vp.clearPageKeys(page);
    for (const key of ['s', 'f', 'ArrowRight', 'Escape']) {
      await page.keyboard.press(key);
    }
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble' })).toHaveLength(4);
    expect(await vp.rate(page)).toBe(1);
    const box = await page.locator('#v').boundingBox();
    await page.mouse.move(box.x + 100, box.y + 100);
    await page.mouse.move(box.x + 120, box.y + 120);
    await page.waitForTimeout(400);
    expect(await page.locator('velocity-player-ui').count()).toBe(0);

    // Subdomains are covered, look-alike domains are not.
    const other = await page.context().newPage();
    await vp.open(other, 'basic.html', { host: 'sub.localhost' });
    expect((await vp.debug(other)).blocked).toBe(true);
    await vp.open(other, 'basic.html', { host: '127.0.0.1' });
    expect((await vp.debug(other)).blocked).toBe(false);
    await other.close();
    await page.bringToFront();

    // Unblock: works straight away, no reload. The speed remembered for the
    // site applies again, and shortcuts are back.
    await vp.storage.settings({ blocklist: [] });
    await expect.poll(async () => (await vp.debug(page)).active).toBe(true);
    await expect.poll(() => vp.rate(page)).toBe(2);
    await page.keyboard.press('s');
    await expect.poll(() => vp.rate(page)).toBe(2.1);

    // Block again while theater mode is on: the page is put back.
    await page.keyboard.press('f');
    await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
    await vp.storage.settings({ blocklist: ['localhost'] });
    await expect.poll(async () => (await vp.debug(page)).active).toBe(false);
    expect((await page.locator('#player').boundingBox()).width).toBe(640);
    expect(await page.locator('#player').getAttribute('popover')).toBeNull();
    expect(await page.locator('velocity-player-ui').count()).toBe(0);
  });
});
