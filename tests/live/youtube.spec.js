/*
 * Checks against the real YouTube watch page. Needs network access and
 * depends on a third-party site, so it is not part of `npm test`:
 *
 *   npm run test:live
 */
const path = require('node:path');
const { test, expect } = require('../support/fixtures');

const WATCH_URL = process.env.YOUTUBE_URL || 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
const SHOTS = path.join(__dirname, '..', '..', 'test-results', 'live');

test.describe.configure({ mode: 'serial' });
test.setTimeout(120000);

async function openWatchPage(page, vp, url = WATCH_URL) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  // Cookie consent interstitial (shown in some regions).
  const consent = page.locator('button:has-text("Reject all"), button:has-text("Accept all")').first();
  if (await consent.isVisible({ timeout: 4000 }).catch(() => false)) {
    await consent.click();
  }

  await page.waitForSelector('#movie_player video', { timeout: 30000 });
  await vp.ready(page);

  // Start playback the way a person would if autoplay did not.
  const playing = () => page.evaluate(() => {
    const video = document.querySelector('#movie_player video');
    return !!video && !video.paused && video.readyState > 2;
  });
  if (!(await expect.poll(playing, { timeout: 8000 }).toBe(true).then(() => true, () => false))) {
    await page.locator('#movie_player').click({ position: { x: 200, y: 150 } });
    await expect.poll(playing, { timeout: 20000 }).toBe(true);
  }
  await page.mouse.move(3, 3);
}

const rate = (page) => page.evaluate(() => document.querySelector('#movie_player video').playbackRate);

// Points across the window where the top-most element is not part of the player.
function uncoveredPoints(page) {
  return page.evaluate(() => {
    const player = document.querySelector('#movie_player');
    const misses = [];
    for (let row = 0; row < 8; row += 1) {
      for (let column = 0; column < 8; column += 1) {
        const x = Math.round((window.innerWidth - 1) * (column + 0.5) / 8);
        const y = Math.round((window.innerHeight - 1) * (row + 0.5) / 8);
        const top = document.elementsFromPoint(x, y).find((element) => element.localName !== 'velocity-player-ui');
        if (!top || !player.contains(top)) {
          misses.push(`${x},${y}: ${top ? top.localName + (top.id ? '#' + top.id : '') : 'nothing'}`);
        }
      }
    }
    return misses;
  });
}

test('theater mode covers the page; nothing from the page shows through', async ({ page, vp }) => {
  await openWatchPage(page, vp);
  const before = await page.locator('#movie_player').boundingBox();
  expect((await uncoveredPoints(page)).length).toBeGreaterThan(5);
  await page.screenshot({ path: path.join(SHOTS, 'youtube-1-before.png') });

  await page.keyboard.press('f');
  await expect.poll(async () => (await vp.debug(page)).theater).toBe(true);
  // Our F, not YouTube's fullscreen.
  expect(await page.evaluate(() => !!document.fullscreenElement)).toBe(false);

  await page.waitForTimeout(600);
  const box = await page.locator('#movie_player').boundingBox();
  const viewport = page.viewportSize();
  expect(box).toEqual({ x: 0, y: 0, width: viewport.width, height: viewport.height });
  expect(await uncoveredPoints(page)).toEqual([]);
  await page.screenshot({ path: path.join(SHOTS, 'youtube-2-theater.png') });

  // YouTube's own control bar must have followed the new size.
  await page.mouse.move(400, 400);
  await page.mouse.move(420, 420);
  const chrome = await page.locator('.ytp-chrome-bottom').boundingBox();
  expect(chrome.width).toBeGreaterThan(viewport.width * 0.9);
  expect(chrome.y + chrome.height).toBeGreaterThan(viewport.height - 40);
  await page.screenshot({ path: path.join(SHOTS, 'youtube-3-theater-controls.png') });

  await page.keyboard.press('Escape');
  await expect.poll(async () => (await vp.debug(page)).theater).toBe(false);
  await page.waitForTimeout(600);
  const after = await page.locator('#movie_player').boundingBox();
  expect(Math.abs(after.width - before.width)).toBeLessThan(2);
  expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  await page.screenshot({ path: path.join(SHOTS, 'youtube-4-after.png') });
});

test('speed keys work, browser shortcuts are left alone, speed survives next video and reload', async ({ page, vp }) => {
  await openWatchPage(page, vp);

  await page.keyboard.press('s');
  await page.keyboard.press('s');
  await page.keyboard.press('s');
  await expect.poll(() => rate(page)).toBe(1.3);

  // Cmd/Ctrl+F belongs to the browser.
  await page.keyboard.press('Meta+f');
  await page.keyboard.press('Control+f');
  expect((await vp.debug(page)).theater).toBe(false);
  expect(await rate(page)).toBe(1.3);

  // Typing in the search box must type.
  const search = page.locator('input[name="search_query"]').first();
  await search.click();
  await page.keyboard.type('fads');
  await expect(search).toHaveValue('fads');
  expect(await rate(page)).toBe(1.3);
  await search.fill('');
  await page.mouse.click(5, 300);

  // Next video through YouTube's own in-page navigation.
  const related = page.locator('ytd-watch-next-secondary-results-renderer a[href*="/watch?v="]').first();
  await related.waitFor({ timeout: 20000 });
  const firstUrl = page.url();
  await related.click();
  await expect.poll(() => page.url(), { timeout: 20000 }).not.toBe(firstUrl);
  await expect.poll(async () => page.evaluate(() => {
    const video = document.querySelector('#movie_player video');
    return !!video && !video.paused && video.readyState > 2 && video.currentTime > 0.5;
  }), { timeout: 30000 }).toBe(true);
  await page.waitForTimeout(2500);
  expect(await rate(page)).toBe(1.3);

  // And a full reload.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#movie_player video', { timeout: 30000 });
  await expect.poll(async () => page.evaluate(() => {
    const video = document.querySelector('#movie_player video');
    return !!video && video.readyState > 2;
  }), { timeout: 30000 }).toBe(true);
  await page.waitForTimeout(2500);
  expect(await rate(page)).toBe(1.3);
});
