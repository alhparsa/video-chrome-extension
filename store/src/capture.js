#!/usr/bin/env node
/*
 * Captures the real extension on YouTube for the store images.
 * Usage: node store/src/capture.js [extension-dir]   (defaults to the repo root)
 *
 * The video is "Spring" by Blender Studio, licensed CC BY 4.0. Keep to openly
 * licensed videos here, and keep the credit in store/description.txt.
 */
const fs = require('node:fs');
const path = require('node:path');
const withExtension = require('./browser');

const VIDEO = 'https://www.youtube.com/watch?v=WhWc3b3KhnY&t=30s';
const FRAME = 41; // seconds
const OUT = path.join(__dirname, 'raw');

// Under about 1000px YouTube moves other people's thumbnails below the video, out of frame.
withExtension({ width: 960, height: 640 }, async ({ context, worker, id }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const page = await context.newPage();

  const open = async () => {
    await page.goto(VIDEO, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      const v = document.querySelector('#movie_player video');
      if (v?.paused && v.readyState > 2) v.play().catch(() => {});
      document.querySelector('#movie_player')?.setPlaybackQualityRange?.('hd1080', 'hd1080');
      return v && !v.paused && v.readyState > 2 && v.videoWidth >= 1280 && !document.querySelector('.ad-showing');
    }, null, { timeout: 30000, polling: 500 });
  };
  const state = () => page.evaluate(() => {
    const v = document.querySelector('#movie_player video');
    const r = document.querySelector('#movie_player').getBoundingClientRect();
    return { rate: v.playbackRate, time: +v.currentTime.toFixed(1), player: `${r.width}x${r.height}` };
  });
  // Plays up to the chosen frame, then points at the video so its controls show.
  const shoot = async (name, clip) => {
    await page.evaluate((t) => { document.querySelector('#movie_player video').currentTime = t - 3; }, FRAME);
    await page.waitForFunction((t) => {
      const v = document.querySelector('#movie_player video');
      return !v.seeking && v.readyState > 2 && v.currentTime >= t && v.currentTime < t + 5;
    }, FRAME, { timeout: 20000, polling: 50 });
    await page.mouse.move(480, 230);
    await page.mouse.move(500, 240);
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(OUT, name), clip });
  };

  await open();
  await page.keyboard.press('z');
  await page.waitForTimeout(300);
  const speed = await state();
  if (speed.rate === 1) throw new Error('The speed shortcut had no effect: the extension is not working in this build');
  await shoot('overlay.png', { x: 0, y: 0, width: 960, height: 500 });
  console.log('speed:', JSON.stringify(await state()));

  const popup = async () => {
    // A toolbar popup cannot be opened headlessly, so load it in a tab and point it at the video tab.
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ active: true }))[0].id);
    const tab = await context.newPage();
    await tab.addInitScript((t) => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = async (info) => (info?.active ? [await chrome.tabs.get(t)] : query(info));
    }, tabId);
    await tab.setViewportSize({ width: 300, height: 420 });
    await tab.goto(`chrome-extension://${id}/src/popup/popup.html`);
    await tab.waitForTimeout(600);
    console.log('popup:', await tab.locator('#status-pill').textContent(), await tab.locator('#rate-text').textContent());
    await tab.screenshot({ path: path.join(OUT, 'popup.png'), fullPage: true });
    await tab.close();
  };
  await popup();

  const options = await context.newPage();
  await options.setViewportSize({ width: 760, height: 760 });
  await options.goto(`chrome-extension://${id}/src/options/options.html`);
  await options.waitForTimeout(400);
  await options.locator('.panel', { has: options.locator('#shortcut-grid') }).screenshot({ path: path.join(OUT, 'shortcuts.png') });
  await options.close();

  await page.bringToFront();
  await open();
  await page.waitForTimeout(500);
  console.log('speed after reload:', (await state()).rate);
  await page.setViewportSize({ width: 960, height: 402 }); // the film's own shape, so no black bars
  await page.keyboard.press('f');
  await page.waitForTimeout(1500);
  await shoot('theater.png');
  console.log('theater:', JSON.stringify(await state()));
});
