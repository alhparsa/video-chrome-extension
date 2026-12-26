#!/usr/bin/env node
/*
 * Checks that every shortcut the listing advertises works, on a local page.
 * Usage: node store/src/check.js [extension-dir]
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const withExtension = require('./browser');

const server = http.createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(fs.readFileSync(path.join(__dirname, 'demo.html')));
}).listen(0);

withExtension({ width: 1000, height: 562 }, async ({ context }) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log('page error:', error.message));
  await page.goto(`http://localhost:${server.address().port}/`);
  await page.evaluate(() => window.ready);
  await page.waitForTimeout(500);
  // Muted looping video counts as background video until the user clicks it.
  await page.click('#v');

  let failed = 0;
  const check = (label, ok, detail = '') => { if (!ok) failed += 1; console.log(ok ? 'ok  ' : 'FAIL', label, detail); };
  const read = (key) => page.evaluate((k) => document.getElementById('v')[k], key);
  const press = async (key) => { await page.keyboard.press(key); await page.waitForTimeout(250); };

  await press('z'); const toggled = await read('playbackRate'); check('Z switches speed', toggled !== 1, toggled);
  await press('s'); const faster = await read('playbackRate'); check('S faster', faster > toggled, faster);
  await press('a'); check('A slower', await read('playbackRate') < faster);
  await press('d'); check('D resets', await read('playbackRate') === 1);
  await press('f'); check('F theater', await page.evaluate(() => document.querySelector('.player').getBoundingClientRect().width === innerWidth));
  await press('Escape');
  const file = page.waitForEvent('download', { timeout: 4000 }).then((d) => d.suggestedFilename(), () => null);
  await press('x'); const name = await file; check('X screenshot', !!name, name);
  await press('p'); check('P picture in picture', await page.evaluate(() => !!document.pictureInPictureElement));
  await page.evaluate(() => document.exitPictureInPicture().catch(() => {}));
  await page.evaluate(() => { document.getElementById('v').currentTime = 1; });
  await page.waitForTimeout(150); await press('r'); await page.waitForTimeout(500); await press('r');
  const times = [];
  for (let i = 0; i < 8; i += 1) { await page.waitForTimeout(250); times.push(await read('currentTime')); }
  check('R loops a section', times.every((t) => t > 0.9 && t < 2.6), times.map((t) => t.toFixed(1)).join(' '));
  await page.evaluate(() => document.getElementById('v').pause());
  const before = await read('currentTime'); await press('.'); const next = await read('currentTime');
  check('. next frame', next > before); await press(','); check(', previous frame', await read('currentTime') < next);
  await press('d'); await press('s'); const chosen = await read('playbackRate'); await page.waitForTimeout(500);
  // Saved speeds skip muted looping clips on purpose, so use an ordinary video here.
  await page.goto(`http://localhost:${server.address().port}/?plain`); await page.evaluate(() => window.ready); await page.waitForTimeout(500);
  await page.click('#v'); await page.waitForTimeout(500);
  check('Speed is remembered for the site', chosen !== 1 && await read('playbackRate') === chosen, chosen);
  await page.evaluate(() => { document.getElementById('v').loop = true; });
  for (let i = 0; i < 160; i += 1) await page.keyboard.press('s');
  await page.waitForTimeout(250); check('Top speed is 16x', await read('playbackRate') === 16, await read('playbackRate'));
  for (let i = 0; i < 165; i += 1) await page.keyboard.press('a');
  await page.waitForTimeout(250); check('Lowest speed is 0.1x', await read('playbackRate') === 0.1, await read('playbackRate'));
  if (failed) process.exitCode = 1;
}).finally(() => server.close());
