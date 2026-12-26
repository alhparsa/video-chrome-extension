#!/usr/bin/env node
/* Renders assets/*.svg to icons/*.png. The 128px icon has the 16px margin the store asks for. */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');

const ROOT = path.join(__dirname, '..');
const SIZES = { 16: 'icon-small.svg', 32: 'icon-small.svg', 48: 'icon-small.svg', 128: 'icon-source.svg' };

(async () => {
  const browser = await chromium.launch();
  try {
    for (const [size, file] of Object.entries(SIZES)) {
      const px = Number(size);
      const svg = fs.readFileSync(path.join(ROOT, 'assets', file), 'utf8');
      const page = await browser.newPage({ viewport: { width: px, height: px } });
      await page.setContent(`<style>body{margin:0}svg{display:block;width:${px}px;height:${px}px}</style>${svg}`);
      await page.screenshot({ path: path.join(ROOT, 'icons', `icon${px}.png`), omitBackground: true });
      await page.close();
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
