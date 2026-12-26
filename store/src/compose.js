#!/usr/bin/env node
/* Lays the captures from capture.js out as store screenshots and promo tiles. */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const STORE = path.join(__dirname, '..');
const uri = (file, type) => `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
const raw = (name) => uri(path.join(__dirname, 'raw', name), 'image/png');
const icon = uri(path.join(STORE, '..', 'assets', 'icon-small.svg'), 'image/svg+xml');

const CSS = `*{box-sizing:border-box}body{margin:0;overflow:hidden;background:#f6f6f4;color:#111;font-family:system-ui,"Helvetica Neue",sans-serif}
h1{margin:0;font-weight:600;font-size:52px;letter-spacing:-.03em;line-height:1.1}
.win{border:1px solid #d5d5d2;border-radius:12px;overflow:hidden;background:#fff}
.bar{height:36px;background:#fff;border-bottom:1px solid #e6e6e3;display:flex;align-items:center;gap:7px;padding:0 14px}.bar i{width:10px;height:10px;border-radius:50%;background:#dededb}.bar img{width:20px;margin-left:auto}
.win>img{display:block;width:100%}
.shot{padding:56px 80px 0}
kbd{display:grid;place-items:center;width:76px;height:76px;border:1px solid #cfcfcb;border-radius:12px;background:#fff;font:500 30px system-ui}`;
const win = (img, w, style = '') => `<div class="win" style="width:${w}px;${style}"><div class="bar"><i></i><i></i><i></i><img src="${icon}"></div><img src="${raw(img)}"></div>`;
const shot = (title, body) => `<div class="shot"><h1>${title}</h1>${body}</div>`;
const key = (k, label) => `<div style="display:flex;align-items:center;gap:26px"><kbd>${k}</kbd><span style="font-size:28px">${label}</span></div>`;
const glyph = (w) => `<svg width="${w}" viewBox="8 9 17.3 14" style="display:block"><rect x="8" y="9" width="3.6" height="14" rx="1.6" fill="#fff"/><path d="M15.6 10.6L23.8 16L15.6 21.4Z" fill="#fff" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>`;

const IMAGES = {
  'screenshots/1-speed.png': [1280, 800, shot('Speed, right on the video', win('overlay.png', 1120, 'margin-top:44px'))],
  'screenshots/2-theater.png': [1280, 800, shot('Fill the window, keep your tabs', win('theater.png', 1120, 'margin-top:44px'))],
  'screenshots/3-popup.png': [1280, 800, `<div style="display:flex;height:800px;align-items:center;justify-content:space-between;padding:0 120px 0 80px"><h1>Quick controls,<br>one click away</h1><img src="${raw('popup.png')}" style="height:660px;border:1px solid #d5d5d2;border-radius:14px"></div>`],
  'screenshots/4-keys.png': [1280, 800, shot('Control it from the keyboard', `<div style="display:grid;grid-template-columns:1fr 1fr;gap:36px 60px;margin-top:84px">${[['A', 'Slower'], ['S', 'Faster'], ['F', 'Theater mode'], ['P', 'Picture in picture'], ['R', 'A-B loop'], ['X', 'Save a screenshot'], [',', 'Back one frame'], ['.', 'Forward one frame']].map((a) => key(...a)).join('')}</div>`)],
  'screenshots/5-customize.png': [1280, 800, `<div style="display:flex;height:800px;align-items:center;justify-content:space-between;padding:0 80px"><h1>Change<br>any shortcut</h1><img src="${raw('shortcuts.png')}" style="height:660px"></div>`],
  'promo/small-440x280.png': [440, 280, `<div style="height:280px;background:#2360ff;display:grid;place-items:center">${glyph(124)}</div>`],
  'promo/marquee-1400x560.png': [1400, 560, `<div style="position:relative;height:560px;background:#2360ff;color:#fff"><div style="position:absolute;left:88px;top:0;height:560px;display:flex;flex-direction:column;justify-content:center;gap:36px">${glyph(84)}<h1 style="font-size:60px">Velocity Player</h1></div>${win('theater.png', 860, 'position:absolute;left:640px;top:72px;border:0')}</div>`]
};

(async () => {
  const browser = await chromium.launch();
  for (const [name, [width, height, html]] of Object.entries(IMAGES)) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.setContent(`<style>${CSS}body{width:${width}px;height:${height}px}</style>${html}`);
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(STORE, name) });
    await page.close();
  }
  await browser.close();
})().catch((error) => { console.error(error); process.exit(1); });
