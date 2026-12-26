const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
const exists = (file) => fs.existsSync(path.join(ROOT, file));

test('every file the manifest points at exists', () => {
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((entry) => entry.js)
  ];
  for (const file of files) {
    assert.ok(exists(file), `${file} is missing`);
  }
});

test('the worker re-injects exactly the scripts the manifest declares, in the same order', () => {
  // After an install or update the worker injects into tabs that are already
  // open; a list that drifts from the manifest would load a broken half.
  const source = fs.readFileSync(path.join(ROOT, manifest.background.service_worker), 'utf8');
  const block = /const CONTENT_SCRIPT_FILES = \[([\s\S]*?)\];/.exec(source);
  assert.ok(block, 'CONTENT_SCRIPT_FILES not found in the service worker');
  const injected = [...block[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual(injected, manifest.content_scripts[0].js);
});

test('content scripts load before the page and in every frame', () => {
  const [scripts] = manifest.content_scripts;
  // document_start is what puts our key listener ahead of the page's own.
  assert.equal(scripts.run_at, 'document_start');
  assert.equal(scripts.all_frames, true);
  assert.equal(scripts.match_about_blank, true);
  assert.equal(scripts.match_origin_as_fallback, true);
  assert.equal(scripts.js[0], 'src/shared/core.js', 'shared core must load first');
  assert.equal(scripts.js.at(-1), 'src/content/main.js', 'entry point must load last');
});

test('the browser-level command cannot shadow Find', () => {
  // On macOS Chrome reads "Ctrl" in a suggested key as Command, so "Ctrl+F"
  // (what version 1.0 shipped) meant Cmd+F.
  const keys = Object.values(manifest.commands['toggle-fullwindow'].suggested_key);
  for (const key of keys) {
    assert.doesNotMatch(key, /^(Ctrl|Command|MacCtrl)\+F$/i);
    assert.match(key, /\+Shift\+|Alt\+/, `${key} should need more than one modifier-free key`);
  }
});

test('nothing is exposed to web pages and permissions stay minimal', () => {
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.deepEqual([...manifest.permissions].sort(), ['scripting', 'storage']);
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.ok(manifest.description.length <= 132, 'store summary limit');
});

test('popup and settings pages load the shared core before their own script', () => {
  for (const page of [manifest.action.default_popup, manifest.options_ui.page]) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(scripts.length >= 2, `${page} should load core.js and its own script`);
    assert.match(scripts[0], /shared\/core\.js$/);
    for (const script of scripts) {
      assert.ok(fs.existsSync(path.join(ROOT, path.dirname(page), script)), `${page} -> ${script} is missing`);
    }
  }
});
