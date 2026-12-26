#!/usr/bin/env node
/*
 * Generates the media fixtures used by the end-to-end tests:
 *   tests/fixtures/media/clip.webm  - 30 s, 640x360, 25 fps VP9, frame counter burned in
 *   tests/fixtures/media/short.webm - 6 s version of the same thing
 *   tests/fixtures/media/tone.wav   - 30 s, 440 Hz sine
 *
 * There is no dependency on a system ffmpeg: frames are drawn on a canvas in
 * headless Chromium and piped as JPEGs into the ffmpeg build that Playwright
 * downloads alongside its browsers.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MEDIA_DIR = path.join(__dirname, '..', 'fixtures', 'media');
const WIDTH = 640;
const HEIGHT = 360;
const FPS = 25;

async function main() {
  const force = process.argv.includes('--force');
  fs.mkdirSync(MEDIA_DIR, { recursive: true });

  const targets = [
    { file: 'clip.webm', seconds: 30 },
    { file: 'short.webm', seconds: 6 }
  ];
  const missing = targets.filter((target) => force || !fs.existsSync(path.join(MEDIA_DIR, target.file)));

  if (missing.length > 0) {
    const ffmpeg = findPlaywrightFfmpeg();
    const { chromium } = require('@playwright/test');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      for (const target of missing) {
        await renderVideo(page, ffmpeg, path.join(MEDIA_DIR, target.file), target.seconds);
        console.log(`wrote ${target.file}`);
      }
    } finally {
      await browser.close();
    }
  }

  const wavPath = path.join(MEDIA_DIR, 'tone.wav');
  if (force || !fs.existsSync(wavPath)) {
    fs.writeFileSync(wavPath, makeSineWav({ seconds: 30, frequency: 440 }));
    console.log('wrote tone.wav');
  }
}

function findPlaywrightFfmpeg() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright')
  ].filter(Boolean);

  for (const root of roots) {
    if (!fs.existsSync(root)) {
      continue;
    }
    const builds = fs.readdirSync(root).filter((name) => name.startsWith('ffmpeg-')).sort().reverse();
    for (const build of builds) {
      for (const binary of ['ffmpeg-mac', 'ffmpeg-linux', 'ffmpeg-win64.exe']) {
        const candidate = path.join(root, build, binary);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  throw new Error('Could not find the Playwright ffmpeg build. Run: npx playwright install ffmpeg');
}

async function renderVideo(page, ffmpegPath, outputPath, seconds) {
  const totalFrames = seconds * FPS;
  const ffmpeg = spawn(ffmpegPath, [
    '-y', '-loglevel', 'error',
    '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-an', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p',
    '-b:v', '250k', '-g', String(FPS), '-deadline', 'realtime', '-cpu-used', '8',
    outputPath
  ], { stdio: ['pipe', 'inherit', 'inherit'] });

  const finished = new Promise((resolve, reject) => {
    ffmpeg.on('error', reject);
    ffmpeg.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`))));
  });

  await page.setContent(`<canvas id="c" width="${WIDTH}" height="${HEIGHT}"></canvas>`);

  const batchSize = 50;
  for (let start = 0; start < totalFrames; start += batchSize) {
    const count = Math.min(batchSize, totalFrames - start);
    const frames = await page.evaluate(drawFrames, { start, count, fps: FPS, totalFrames });
    for (const base64 of frames) {
      const ok = ffmpeg.stdin.write(Buffer.from(base64, 'base64'));
      if (!ok) {
        await new Promise((resolve) => ffmpeg.stdin.once('drain', resolve));
      }
    }
  }

  ffmpeg.stdin.end();
  await finished;
}

// Runs in the page.
function drawFrames({ start, count, fps, totalFrames }) {
  const canvas = document.getElementById('c');
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  const out = [];

  for (let frame = start; frame < start + count; frame += 1) {
    const t = frame / fps;
    const hue = Math.round((frame / totalFrames) * 360);
    ctx.fillStyle = `hsl(${hue}, 55%, 22%)`;
    ctx.fillRect(0, 0, width, height);

    // A moving bar so motion is obvious, plus a progress strip.
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fillRect(((frame * 8) % (width + 80)) - 80, 0, 80, height);
    ctx.fillStyle = '#22d3ee';
    ctx.fillRect(0, height - 10, (frame / totalFrames) * width, 10);

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.font = 'bold 96px Helvetica, Arial, sans-serif';
    ctx.fillText(t.toFixed(2) + 's', width / 2, height / 2 + 10);
    ctx.font = 'bold 30px Helvetica, Arial, sans-serif';
    ctx.fillText('frame ' + frame, width / 2, height / 2 + 70);

    out.push(canvas.toDataURL('image/jpeg', 0.8).split(',')[1]);
  }

  return out;
}

function makeSineWav({ seconds, frequency }) {
  const sampleRate = 22050;
  const samples = seconds * sampleRate;
  const buffer = Buffer.alloc(44 + samples * 2);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);

  for (let i = 0; i < samples; i += 1) {
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.25;
    buffer.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }

  return buffer;
}

module.exports = { main, MEDIA_DIR };

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
