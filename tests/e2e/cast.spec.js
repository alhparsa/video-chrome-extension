const { test, expect } = require('../support/fixtures');

/*
 * Casting, end to end on the extension's side: real keys and clicks, the real
 * content scripts, service worker and popup. Chrome's own half (the device
 * picker, the cast route, the device) is the stand-in from fake-cast.js,
 * because the test browser must not reach for real devices. What a real
 * Chromecast does with the stream it is given can only be checked by hand.
 */

const video = (page) => page.locator('#v');
const device = async (page, vp) => (await vp.cast.state(page)).receiver;
const hud = async (page, vp) => (await vp.overlay(page)).hudText;

async function startCasting(page, vp) {
  await page.keyboard.press('Shift+c');
  await expect.poll(async () => (await device(page, vp))?.playerState, { message: 'device playing' }).toBe('PLAYING');
}

test.describe('casting a video with a plain URL', () => {
  test.beforeEach(async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.cast.install(page);
    await vp.play(page);
  });

  test('the bar offers Cast once Chrome reports a device; the device loads the URL and the tab becomes the remote', async ({ page, vp }) => {
    await vp.hoverVideo(page);
    await expect.poll(async () => (await vp.overlay(page)).rects.cast.width, { message: 'Cast button on the bar' }).toBeGreaterThan(0);

    await video(page).evaluate((element) => { element.currentTime = 12; });
    await vp.clickBar(page, 'cast');
    await expect.poll(async () => (await device(page, vp))?.playerState).toBe('PLAYING');

    const state = await vp.cast.state(page);
    // Chrome's picker was opened from the click itself.
    expect(state.log.find((entry) => entry.call === 'start')).toEqual({ call: 'start', gesture: true });
    expect(state.log.filter((entry) => entry.dropped)).toEqual([]);

    // The device was handed the video's own address, at the position the tab was at.
    const [load] = state.log.filter((entry) => entry.type === 'LOAD');
    expect(load.body.media.contentId).toBe(vp.url('media/clip.webm'));
    expect(load.body.media.contentType).toBe('video/webm');
    expect(load.body.media.streamType).toBe('BUFFERED');
    expect(load.body.media.metadata.title).toBe('Basic player');
    expect(load.body.currentTime).toBeGreaterThanOrEqual(12);
    expect(load.body.currentTime).toBeLessThan(15);

    // The tab stops playing: the device plays it now.
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);
    await expect.poll(() => hud(page, vp)).toBe('Casting to Test TV');
    const debug = await vp.debug(page);
    expect(debug.media[0].cast.state).toBe('connected');
    expect((await vp.storage.get()).castUsed).toBe(true);

    // Clicking the button again stops the device and carries on here from
    // where the device got to.
    await vp.cast.device(page, 'setPlayer', { currentTime: 21, playerState: 'PAUSED' });
    await vp.hoverVideo(page);
    await vp.clickBar(page, 'cast');
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect((await vp.cast.sent(page, 'STOP')).length).toBe(1);
    await expect.poll(() => hud(page, vp)).toBe('Casting stopped');
    expect(await video(page).evaluate((element) => element.currentTime)).toBeCloseTo(21, 0);
    expect((await vp.debug(page)).media[0].cast.state).toBe('idle');
  });

  test('skip, speed and volume keys control the device while casting, not the tab', async ({ page, vp }) => {
    await video(page).evaluate((element) => { element.currentTime = 5; });
    await startCasting(page, vp);
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);
    const localTime = await video(page).evaluate((element) => element.currentTime);
    await vp.cast.device(page, 'setPlayer', { currentTime: 8, playerState: 'PAUSED' });

    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await device(page, vp)).currentTime).toBe(18);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(async () => (await device(page, vp)).currentTime).toBe(8);

    // Two quick presses add up.
    await page.keyboard.press('s');
    await page.keyboard.press('s');
    await expect.poll(async () => (await device(page, vp)).playbackRate).toBe(1.2);
    await expect.poll(() => hud(page, vp)).toBe('1.20× on the device');
    await page.keyboard.press('d');
    await expect.poll(async () => (await device(page, vp)).playbackRate).toBe(1);

    await page.keyboard.press('w');
    await expect.poll(async () => (await device(page, vp)).volume.level).toBe(0.45);
    await expect.poll(() => hud(page, vp)).toBe('Device volume 45%');
    await page.keyboard.press('q');
    await expect.poll(async () => (await device(page, vp)).volume.level).toBe(0.5);

    // The tab's own video was left alone.
    expect(await video(page).evaluate((element) => [element.playbackRate, element.volume, element.paused])).toEqual([1, 1, true]);
    expect(await video(page).evaluate((element) => element.currentTime)).toBe(localTime);
    expect((await vp.cast.state(page)).log.filter((entry) => entry.dropped)).toEqual([]);
  });

  test('pressing the page\'s play or resume button while casting never interrupts the device', async ({ page, vp }) => {
    await startCasting(page, vp);
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);

    // The site shows its player as paused, so people press play. The device
    // is already playing: nothing changes there, and the tab stays paused.
    await page.locator('#play').click();
    await expect.poll(() => hud(page, vp)).toBe('Playing on Test TV');
    await page.waitForTimeout(300);
    expect((await device(page, vp)).playerState).toBe('PLAYING');
    expect(await vp.cast.sent(page, 'PAUSE')).toEqual([]);
    expect(await video(page).evaluate((element) => element.paused)).toBe(true);

    // If the device is paused, the same press starts it.
    await vp.cast.device(page, 'setPlayer', { playerState: 'PAUSED' });
    await page.locator('#play').click();
    await expect.poll(async () => (await device(page, vp)).playerState).toBe('PLAYING');
    expect(await video(page).evaluate((element) => element.paused)).toBe(true);

    // A page script starting the video on its own, with no key or click behind
    // it, does not touch the device. (Scheduled from here and left to fire
    // after the user activation this call itself grants has lapsed.)
    await vp.cast.device(page, 'setPlayer', { playerState: 'PAUSED' });
    await page.evaluate(() => {
      window.__autoPlayed = false;
      setTimeout(() => {
        window.__autoPlayed = true;
        document.getElementById('v').play().catch(() => {});
      }, 5600);
    });
    await page.waitForFunction(() => window.__autoPlayed, null, { timeout: 10000 });
    await page.waitForTimeout(300);
    expect((await device(page, vp)).playerState).toBe('PAUSED');
    expect(await video(page).evaluate((element) => element.paused)).toBe(true);
  });

  test('the bar stays up while casting, names the device, and plays or pauses it; so does Space', async ({ page, vp }) => {
    await startCasting(page, vp);
    await page.mouse.move(4, 4);
    // Not hovering, and still shown.
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(true);
    const bar = await vp.overlay(page);
    expect(bar.rects.label.width).toBeGreaterThan(0);
    expect(bar.rects.device.width).toBeGreaterThan(0);
    expect(bar.labelText).toBe('Test TV');

    await vp.clickBar(page, 'device');
    await expect.poll(async () => (await device(page, vp)).playerState).toBe('PAUSED');
    await expect.poll(() => hud(page, vp)).toBe('Paused on Test TV');
    await vp.clickBar(page, 'device');
    await expect.poll(async () => (await device(page, vp)).playerState).toBe('PLAYING');

    // Space is the page's own play key; while casting it is the device's.
    await page.mouse.move(4, 4);
    await vp.clearPageKeys(page);
    await page.keyboard.press('Space');
    await expect.poll(async () => (await device(page, vp)).playerState).toBe('PAUSED');
    await page.keyboard.press('Space');
    await expect.poll(async () => (await device(page, vp)).playerState).toBe('PLAYING');
    expect(await vp.pageKeys(page, { code: 'Space' })).toEqual([]);
    expect(await video(page).evaluate((element) => element.paused)).toBe(true);

    // The speed shown on the bar is the device's.
    await page.keyboard.press('s');
    await expect.poll(async () => (await vp.overlay(page)).speedText).toBe('1.10×');
    expect(await vp.rate(page)).toBe(1);

    // Once the cast is over the bar goes back to showing on hover only, and
    // Space is the page's again.
    await page.keyboard.press('Shift+c');
    await expect.poll(async () => await device(page, vp)).toBeNull();
    await expect.poll(async () => (await vp.overlay(page)).shown).toBe(false);
    await vp.clearPageKeys(page);
    await page.keyboard.press('Space');
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code: 'Space' })).toHaveLength(1);
  });

  test('a player that keeps restarting itself is left running without sound instead of being fought', async ({ page, vp }) => {
    await startCasting(page, vp);
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);
    // A player that calls play() again every time it is paused.
    await page.evaluate(() => {
      const element = document.getElementById('v');
      window.__restarts = 0;
      element.addEventListener('pause', () => {
        window.__restarts += 1;
        if (window.__restarts < 50) {
          element.play().catch(() => {});
        }
      });
      element.play().catch(() => {});
    });
    await expect.poll(() => video(page).evaluate((element) => [element.paused, element.muted])).toEqual([false, true]);
    expect(await page.evaluate(() => window.__restarts)).toBeLessThan(10);
    // The device was not disturbed by any of it.
    expect((await device(page, vp)).playerState).toBe('PLAYING');
    expect(await vp.cast.sent(page, 'PAUSE')).toEqual([]);

    // The sound comes back when the cast ends.
    await page.keyboard.press('Shift+c');
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect(await video(page).evaluate((element) => element.muted)).toBe(false);
  });

  test('the cast ending on the device side is picked up', async ({ page, vp }) => {
    await startCasting(page, vp);
    await vp.cast.device(page, 'setPlayer', { currentTime: 17, playerState: 'PAUSED' });
    await vp.cast.device(page, 'stopFromDevice');
    await expect.poll(async () => (await vp.debug(page)).media[0].cast.state).toBe('idle');
    // It did not end from here, and the message says so, with a trace.
    await expect.poll(() => hud(page, vp)).toMatch(/^Casting was stopped from the device or from Chrome \(stopped; paused at 0:17 after \d+s\)$/);
    expect(await video(page).evaluate((element) => element.currentTime)).toBeCloseTo(17, 0);
    // The keys are back to the tab's video.
    await page.keyboard.press('s');
    expect(await vp.rate(page)).toBeCloseTo(1.1);
  });
});

test.describe('casting: when the device stops by itself', () => {
  test.beforeEach(async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.cast.install(page);
    await vp.play(page);
    await video(page).evaluate((element) => { element.currentTime = 4; });
    await startCasting(page, vp);
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);
  });

  test('playing to the end finishes the cast quietly', async ({ page, vp }) => {
    await vp.cast.device(page, 'setPlayer', { currentTime: 29.8, playerState: 'IDLE', idleReason: 'FINISHED' });
    await expect.poll(() => hud(page, vp)).toBe('Finished on Test TV');
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect((await vp.debug(page)).media[0].cast.state).toBe('idle');
  });

  test('the device declaring the video over long before its end is reported, and the tab keeps its place', async ({ page, vp }) => {
    const before = await video(page).evaluate((element) => element.currentTime);
    await vp.cast.device(page, 'setPlayer', { currentTime: 0.6, playerState: 'IDLE', idleReason: 'FINISHED' });
    await expect.poll(() => hud(page, vp)).toMatch(/^Test TV stopped early, as if the video were over \(finished; idle at 0:00 after \d+s\)$/);
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect(await video(page).evaluate((element) => element.currentTime)).toBe(before);
  });

  test('a player error on the device after it had started is reported with where it got to', async ({ page, vp }) => {
    await vp.cast.device(page, 'setPlayer', { currentTime: 6, playerState: 'IDLE', idleReason: 'ERROR' });
    await expect.poll(() => hud(page, vp)).toMatch(/^The device could not load this video\. .*\(player error; idle at 0:06 after \d+s\)$/);
    await expect.poll(async () => await device(page, vp)).toBeNull();
  });

  test('the device being told to stop its player and take something else leaves the cast alone', async ({ page, vp }) => {
    await vp.cast.device(page, 'setPlayer', { playerState: 'IDLE', idleReason: 'INTERRUPTED' });
    await page.waitForTimeout(300);
    expect(await device(page, vp)).not.toBeNull();
    expect((await vp.debug(page)).media[0].cast.state).toBe('connected');
  });
});

test.describe('casting: what is offered and when', () => {
  test('no Cast button without a known device, until one appears or the user has cast before', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.cast.install(page, { devices: false });
    await vp.play(page);
    await vp.hoverVideo(page);
    expect((await vp.overlay(page)).rects.cast.width).toBe(0);
    expect((await vp.overlay(page)).rects.theater.width).toBeGreaterThan(0);

    await vp.cast.device(page, 'setDevices', true);
    await expect.poll(async () => (await vp.overlay(page)).rects.cast.width).toBeGreaterThan(0);
    await vp.cast.device(page, 'setDevices', false);
    await expect.poll(async () => (await vp.overlay(page)).rects.cast.width).toBe(0);

    // Chrome only looks for devices once a cast dialog has been opened, so
    // someone who has cast before gets the button without waiting for that.
    await vp.storage.set({ castUsed: true });
    await page.mouse.move(4, 4);
    await vp.hoverVideo(page);
    await expect.poll(async () => (await vp.overlay(page)).rects.cast.width).toBeGreaterThan(0);
  });

  test('closing Chrome\'s picker changes nothing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.cast.install(page, { pick: 'dismiss' });
    await vp.play(page);
    await page.keyboard.press('Shift+c');
    await expect.poll(async () => (await vp.cast.state(page)).log.some((entry) => entry.call === 'start')).toBe(true);
    await page.waitForTimeout(300);
    expect(await hud(page, vp)).toBe('');
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);
    expect((await vp.debug(page)).media[0].cast.state).toBe('idle');
  });

  test('a stream the device cannot load is reported and the tab keeps playing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.cast.install(page, { load: 'fail' });
    await vp.play(page);
    await page.keyboard.press('Shift+c');
    await expect.poll(() => hud(page, vp)).toContain('The device could not load this video');
    expect(await hud(page, vp)).toContain('LOAD_FAILED');
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);
    expect((await vp.debug(page)).media[0].cast.state).toBe('idle');
  });

  test('with Chrome\'s real API and no device, asking to cast fails with a message and breaks nothing', async ({ page, vp }) => {
    await vp.open(page, 'basic.html');
    await vp.play(page);
    await vp.clearPageKeys(page);
    await page.keyboard.press('Shift+c');
    await expect.poll(() => hud(page, vp)).not.toBe('');
    // Taken as a shortcut; the video carries on.
    expect(await vp.pageKeys(page, { code: 'KeyC' })).toEqual([]);
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);
    await expect.poll(async () => (await vp.debug(page)).media[0].cast.state).toBe('idle');
    // Plain C (captions on many sites) is not ours.
    await page.keyboard.press('c');
    expect(await vp.pageKeys(page, { type: 'keydown', phase: 'document-bubble', code: 'KeyC' })).toHaveLength(1);
  });
});

test.describe('casting a video that is fed through a blob (streaming players)', () => {
  test('the film\'s master playlist is sent to the device, not the advert requested before it', async ({ page, vp }) => {
    await vp.open(page, 'stream.html?manifests=hls');
    await vp.cast.install(page);
    await vp.play(page);
    expect(await video(page).evaluate((element) => element.currentSrc.startsWith('blob:'))).toBe(true);
    expect((await vp.debug(page)).media[0].cast.candidates).toEqual(['hls', 'hls', 'hls']);

    await video(page).evaluate((element) => { element.currentTime = 9; });
    await startCasting(page, vp);
    const [load] = await vp.cast.sent(page, 'LOAD');
    expect(load.body.media.contentId).toBe(vp.url('hls/master.m3u8'));
    expect(load.body.media.contentType).toBe('application/x-mpegURL');
    expect(load.body.media.duration).toBe(30);
    expect('hlsSegmentFormat' in load.body.media).toBe(false);
    expect(load.body.currentTime).toBeGreaterThanOrEqual(9);
    await expect.poll(() => video(page).evaluate((element) => element.paused)).toBe(true);
  });

  test('a stream that only its own page can fetch is still handed to the device, which is the judge', async ({ page, vp }) => {
    await vp.open(page, 'stream.html?manifests=gated');
    await vp.cast.install(page);
    await vp.play(page);
    await startCasting(page, vp);
    // The check made the way a device would ask got nowhere, so the page's
    // own view picked the film (not the advert).
    const [load] = await vp.cast.sent(page, 'LOAD');
    expect(load.body.media.contentId).toBe(vp.url('hls/master.m3u8?gate=referer'));
    expect(load.body.media.duration).toBe(30);
    await expect.poll(() => hud(page, vp)).toBe('Casting to Test TV');
  });

  test('when the device then cannot load it, the message says why, is readable, and stays in the popup', async ({ page, context, vp }) => {
    await vp.open(page, 'stream.html?manifests=gated');
    await vp.cast.install(page, { load: 'fail' });
    await vp.play(page);
    await page.keyboard.press('Shift+c');
    await expect.poll(() => hud(page, vp)).toContain('The site only serves the stream to its own pages');
    const message = await hud(page, vp);
    expect(message).toBe('The device could not load this video. The site only serves the stream to its own pages. (LOAD_FAILED 104; direct: http 404; page: ok)');

    // A long message is laid out as a few lines of text, not a column of words.
    const { hudRect } = await vp.overlay(page);
    expect(hudRect.width).toBeGreaterThan(300);
    expect(hudRect.height).toBeLessThan(120);
    expect(hudRect.x).toBeGreaterThanOrEqual(0);

    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);

    const tab = await vp.tabId(page);
    const id = await vp.extensionId();
    const popup = await context.newPage();
    await popup.addInitScript((tabId) => { chrome.tabs.query = async () => [{ id: tabId }]; }, tab);
    await popup.goto(`chrome-extension://${id}/src/popup/popup.html`);
    await expect(popup.locator('#cast-problem')).toHaveText(message);
  });

  test('a copy-protected stream is not sent', async ({ page, vp }) => {
    await vp.open(page, 'stream.html?manifests=drm');
    await vp.cast.install(page);
    await vp.play(page);
    await page.keyboard.press('Shift+c');
    await expect.poll(() => hud(page, vp)).toContain('copy-protected');
    expect(await vp.cast.sent(page, 'LOAD')).toEqual([]);
    await expect.poll(async () => await device(page, vp)).toBeNull();
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);
  });

  test('a player with no manifest at all (YouTube style) is not offered, and Chrome is not asked', async ({ page, vp }) => {
    await vp.open(page, 'stream.html?manifests=none');
    await vp.cast.install(page);
    await vp.play(page);
    await vp.hoverVideo(page);
    expect((await vp.debug(page)).media[0].cast.candidates).toEqual([]);
    expect((await vp.overlay(page)).rects.cast.width).toBe(0);

    await page.keyboard.press('Shift+c');
    await expect.poll(() => hud(page, vp)).toContain('site\'s own Cast button');
    expect((await vp.cast.state(page)).log).toEqual([]);
    expect(await video(page).evaluate((element) => element.paused)).toBe(false);
  });
});

test.describe('casting from the popup', () => {
  // A toolbar popup cannot be opened from a test, so the same page is loaded
  // in a tab and told which tab it belongs to.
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

  test('the Cast row carries the click into the page, so Chrome will open its picker', async ({ page, context, vp }) => {
    await vp.open(page, 'basic.html');
    // Like Chrome: refuses to open the picker without a user gesture.
    await vp.cast.install(page, { requireGesture: true });
    await vp.play(page);
    // Let the activation from pressing play lapse, so only the popup's click counts.
    await page.waitForTimeout(5300);

    // The control: the same command sent as a plain message reaches the page
    // without a gesture, and Chrome would refuse it.
    const tab = await vp.tabId(page);
    await vp.inWorker((id) => chrome.tabs.sendMessage(
      id,
      { type: 'VP_COMMAND', action: 'toggleCast', explicit: true, source: 'popup' },
      { frameId: 0 }
    ), tab);
    await expect.poll(async () => (await vp.overlay(page)).hudText).toContain('Click the video once, then try casting again');
    // (Reading the log may itself hand the page a gesture, so wait that out too.)
    expect((await vp.cast.state(page)).log.filter((entry) => entry.call === 'start')).toEqual([{ call: 'start', gesture: false }]);
    await page.waitForTimeout(5300);

    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#cast-btn')).toBeVisible();
    await expect(popup.locator('#cast-label')).toHaveText('Cast to a device');
    await popup.locator('#cast-btn').click();

    await expect.poll(async () => (await vp.cast.state(page)).receiver?.playerState).toBe('PLAYING');
    const starts = (await vp.cast.state(page)).log.filter((entry) => entry.call === 'start');
    expect(starts).toEqual([{ call: 'start', gesture: false }, { call: 'start', gesture: true }]);

    await expect(popup.locator('#cast-label')).toHaveText('Stop casting to Test TV');
    await expect(popup.locator('#cast-btn')).toHaveAttribute('aria-pressed', 'true');

    // Play and pause for the device.
    await expect(popup.locator('#cast-play-label')).toHaveText('Pause on Test TV');
    await popup.locator('#cast-play-btn').click();
    await expect.poll(async () => (await vp.cast.state(page)).receiver.playerState).toBe('PAUSED');
    await expect(popup.locator('#cast-play-label')).toHaveText('Play on Test TV');
    await popup.locator('#cast-play-btn').click();
    await expect.poll(async () => (await vp.cast.state(page)).receiver.playerState).toBe('PLAYING');
    await popup.locator('#cast-btn').click();
    await expect.poll(async () => (await vp.cast.state(page)).receiver).toBeNull();
    await expect(popup.locator('#cast-label')).toHaveText('Cast to a device');
    await expect(popup.locator('#cast-play-btn')).toBeHidden();
  });

  test('no Cast row for a player that offers nothing a device could load', async ({ page, context, vp }) => {
    await vp.open(page, 'stream.html?manifests=none');
    await vp.play(page);
    const popup = await openPopup(context, vp, page);
    await expect(popup.locator('#controls')).toBeVisible();
    await expect(popup.locator('#cast-btn')).toBeHidden();
    await expect(popup.locator('#pip-btn')).toBeVisible();
  });
});
