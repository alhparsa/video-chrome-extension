const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../../src/shared/core.js');

function keyEvent(code, modifiers = {}) {
  return { code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...modifiers };
}

function media(overrides = {}) {
  return {
    kind: 'video',
    connected: true,
    paused: true,
    ended: false,
    readyState: 4,
    muted: false,
    volume: 1,
    loop: false,
    controls: false,
    currentTime: 0,
    engaged: false,
    hovered: false,
    lastActiveAt: 0,
    visibleArea: 0,
    inViewport: false,
    pip: false,
    theater: false,
    ...overrides
  };
}

const VIEWPORT = { width: 1440, height: 800 };

test('combos: a bare key never matches the same key with a modifier held', () => {
  const map = core.buildShortcutMap(core.DEFAULT_SHORTCUTS);

  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyF'))), 'toggleFullWindow');
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyF', { metaKey: true }))), undefined, 'Cmd+F must stay free for Find');
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyF', { ctrlKey: true }))), undefined);
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyF', { altKey: true }))), undefined);
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyF', { shiftKey: true }))), undefined);
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyR', { metaKey: true }))), undefined, 'Cmd+R must stay free for Reload');
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyS', { metaKey: true }))), undefined);
});

test('combos: modifier presses and code-less events are not shortcuts', () => {
  assert.equal(core.comboFromEvent(keyEvent('ShiftLeft', { shiftKey: true })), '');
  assert.equal(core.comboFromEvent(keyEvent('MetaRight', { metaKey: true })), '');
  assert.equal(core.comboFromEvent(keyEvent('')), '');
  assert.equal(core.comboFromEvent(null), '');
});

test('combos: normalisation and modifier order', () => {
  assert.equal(core.normalizeCombo('KeyS'), 'KeyS');
  assert.equal(core.normalizeCombo('shift+KeyS'), 'Shift+KeyS');
  assert.equal(core.normalizeCombo('Meta+Shift+Alt+Ctrl+KeyS'), 'Ctrl+Alt+Shift+Meta+KeyS');
  assert.equal(core.normalizeCombo('Cmd+KeyK'), 'Meta+KeyK');
  assert.equal(core.normalizeCombo('Shift'), '');
  assert.equal(core.normalizeCombo('ShiftLeft'), '');
  assert.equal(core.normalizeCombo('Hyper+KeyS'), '');
  assert.equal(core.normalizeCombo(''), '');
  assert.equal(core.normalizeCombo(undefined), '');
  assert.equal(core.comboFromEvent(keyEvent('KeyS', { shiftKey: true, ctrlKey: true })), 'Ctrl+Shift+KeyS');
});

test('combos: a modified shortcut matches only its exact modifiers', () => {
  const map = core.buildShortcutMap({ ...core.DEFAULT_SHORTCUTS, speedUp: 'Shift+KeyS' });
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyS', { shiftKey: true }))), 'speedUp');
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyS'))), undefined);
  assert.equal(map.get(core.comboFromEvent(keyEvent('KeyS', { shiftKey: true, altKey: true }))), undefined);
});

test('combos: unassigned shortcuts are skipped and duplicates are reported', () => {
  const shortcuts = { ...core.DEFAULT_SHORTCUTS, speedUp: '', speedDown: 'KeyF' };
  const map = core.buildShortcutMap(shortcuts);
  assert.equal([...map.values()].includes('speedUp'), false);
  assert.equal(map.get('KeyF'), 'speedDown', 'first action in display order wins');
  assert.deepEqual(core.findShortcutConflicts(shortcuts), [{ combo: 'KeyF', first: 'speedDown', second: 'toggleFullWindow' }]);
  assert.deepEqual(core.findShortcutConflicts(core.DEFAULT_SHORTCUTS), [], 'defaults do not collide');
});

test('combos: display labels', () => {
  assert.equal(core.formatCombo('KeyS'), 'S');
  assert.equal(core.formatCombo('Shift+KeyS'), 'Shift+S');
  assert.equal(core.formatCombo('Ctrl+Alt+Shift+Meta+KeyS', { mac: true }), '⌃⌥⇧⌘S');
  assert.equal(core.formatCombo('ArrowLeft'), '←');
  assert.equal(core.formatCombo('Comma'), ',');
  assert.equal(core.formatCombo('Digit5'), '5');
  assert.equal(core.formatCombo('F8'), 'F8');
  assert.equal(core.formatCombo(''), '');
});

test('settings: defaults, legacy values and bad input', () => {
  const defaults = core.normalizeSettings(undefined);
  assert.equal(defaults.rememberSpeed, 'site');
  assert.equal(defaults.shortcuts.toggleFullWindow, 'KeyF');
  assert.deepEqual(defaults.presets, [1, 1.5, 2]);

  // What version 1.0 stored: bare codes, plus fields that no longer exist.
  const legacy = core.normalizeSettings({
    speedStep: 0.25,
    theme: 'dark',
    licenseKey: 'abc',
    overlayPosition: 'floating',
    presets: [],
    shortcuts: { speedUp: 'KeyE', boostVolumeUp: 'KeyQ' }
  });
  assert.equal(legacy.speedStep, 0.25);
  assert.equal(legacy.shortcuts.speedUp, 'KeyE');
  assert.equal(legacy.shortcuts.speedDown, 'KeyA', 'missing shortcuts fall back to defaults');
  assert.equal('theme' in legacy, false);
  assert.equal('licenseKey' in legacy, false);
  assert.deepEqual(legacy.presets, [1, 1.5, 2]);

  const garbage = core.normalizeSettings({
    speedEnabled: 'yes',
    speedStep: 'fast',
    seekStep: -5,
    overlayTimeout: 1e9,
    rememberSpeed: 'always',
    overlayPos: { x: 4, y: 'top' },
    blocklist: ['https://www.Netflix.com/browse', '', 42, 'netflix.com'],
    shortcuts: { speedUp: 'Shift', resetSpeed: '', toggleLoop: 7 }
  });
  assert.equal(garbage.speedEnabled, true);
  assert.equal(garbage.speedStep, 0.1);
  assert.equal(garbage.seekStep, 1);
  assert.equal(garbage.overlayTimeout, 15000);
  assert.equal(garbage.rememberSpeed, 'site');
  assert.deepEqual(garbage.overlayPos, { x: 0, y: 0 });
  assert.deepEqual(garbage.blocklist, ['netflix.com']);
  assert.equal(garbage.shortcuts.speedUp, 'KeyS', 'an invalid combo falls back to the default');
  assert.equal(garbage.shortcuts.resetSpeed, '', 'an empty combo means unassigned');
  assert.equal(garbage.shortcuts.toggleLoop, 'KeyR');
});

test('settings: normalising twice is stable', () => {
  const once = core.normalizeSettings({ speedStep: 0.333, presets: ['2', 1.25, 2, 'x'], overlayPos: { x: 0.33333333, y: 1 } });
  assert.deepEqual(core.normalizeSettings(once), once);
  assert.deepEqual(once.presets, [2, 1.25]);
});

test('site records keep only meaningful overrides', () => {
  assert.deepEqual(core.normalizeSite(undefined), {});
  assert.deepEqual(core.normalizeSite({ speed: 1.5, overlayHidden: false, overlayPos: null }), { speed: 1.5 });
  assert.deepEqual(core.normalizeSite({ speed: 0, overlayHidden: true }), { overlayHidden: true });
  assert.deepEqual(core.normalizeSite({ speed: 99, overlayPos: { x: 0.5, y: 2 } }), { speed: 16, overlayPos: { x: 0.5, y: 1 } });
  assert.equal(core.isEmptySite({ overlayHidden: false }), true);
  assert.equal(core.isEmptySite({ speed: 1.25 }), false);
});

test('hosts: site keys', () => {
  assert.equal(core.siteKey('www.YouTube.com'), 'youtube.com');
  assert.equal(core.siteKey('m.youtube.com'), 'm.youtube.com');
  assert.equal(core.siteKey(''), 'local-files');
  assert.equal(core.siteKey('example.com.'), 'example.com');
  assert.equal(core.siteStorageKey('youtube.com'), 'site:youtube.com');
  assert.equal(core.siteKeyFromStorageKey('site:youtube.com'), 'youtube.com');
  assert.equal(core.siteKeyFromStorageKey('global'), '');
  assert.equal(core.siteKeyFromUrl('https://www.example.com/watch?v=1'), 'example.com');
  assert.equal(core.siteKeyFromUrl('file:///Users/me/video.mp4'), 'local-files');
  assert.equal(core.siteKeyFromUrl('chrome://extensions'), '');
  assert.equal(core.siteKeyFromUrl('not a url'), '');
});

test('hosts: blocklist entries match on domain boundaries', () => {
  assert.equal(core.parseHostEntry('  https://www.Netflix.com:443/browse?x=1 '), 'netflix.com');
  assert.equal(core.parseHostEntry('*.example.com'), 'example.com');
  assert.equal(core.parseHostEntry('localhost:8080'), 'localhost');
  assert.equal(core.parseHostEntry('not a host!'), '');

  assert.equal(core.hostMatches('netflix.com', 'netflix.com'), true);
  assert.equal(core.hostMatches('www.netflix.com', 'netflix.com'), true);
  assert.equal(core.hostMatches('help.netflix.com', 'netflix.com'), true);
  assert.equal(core.hostMatches('notnetflix.com', 'netflix.com'), false, 'suffix match must not cross a label');
  assert.equal(core.hostMatches('netflix.com.evil.io', 'netflix.com'), false);
  assert.equal(core.hostMatches('netflix.com', ''), false);

  assert.equal(core.isHostBlocked(['blog.example', 'www.youtube.com'], ['youtube.com']), true);
  assert.equal(core.isHostBlocked(['blog.example', 'vimeo.com'], ['youtube.com']), false);
  assert.equal(core.isHostBlocked('youtube.com', []), false);
});

test('rates: clamping, stepping and float noise', () => {
  assert.equal(core.clampRate(1.2345), 1.23);
  assert.equal(core.clampRate(0), 1);
  assert.equal(core.clampRate('abc'), 1);
  assert.equal(core.clampRate(0.01), 0.1);
  assert.equal(core.clampRate(40), 16);

  let rate = 1;
  for (let i = 0; i < 7; i += 1) {
    rate = core.stepRate(rate, 0.1);
  }
  assert.equal(rate, 1.7, 'seven 0.1 steps land exactly on 1.7');
  for (let i = 0; i < 7; i += 1) {
    rate = core.stepRate(rate, -0.1);
  }
  assert.equal(rate, 1);
  assert.equal(core.stepRate(0.1, -0.1), 0.1);
  assert.equal(core.stepRate(16, 0.1), 16);

  assert.equal(core.ratesEqual(1.5, 1.5000001), true);
  assert.equal(core.ratesEqual(1.5, 1.51), false);
  assert.equal(core.formatRate(1.5), '1.50×');
  assert.equal(core.formatTime(75), '1:15');
  assert.equal(core.formatTime(3725), '1:02:05');
});

test('targeting: ambient and never-played media do not capture shortcuts', () => {
  // A muted looping background/GIF-style video, even a large one that is playing.
  assert.equal(core.isEligible(media({ paused: false, muted: true, loop: true, inViewport: true, visibleArea: 900 * 500 }), VIEWPORT), false);
  // A small muted autoplaying video in a feed.
  assert.equal(core.isEligible(media({ paused: false, muted: true, inViewport: true, visibleArea: 500 * 280 }), VIEWPORT), false);
  // A preloaded notification sound that has never played.
  assert.equal(core.isEligible(media({ kind: 'audio' }), VIEWPORT), false);
  // A small, paused, never-played embed.
  assert.equal(core.isEligible(media({ inViewport: true, visibleArea: 300 * 170 }), VIEWPORT), false);
  // Anything that has left the document.
  assert.equal(core.isEligible(media({ connected: false, engaged: true, paused: false }), VIEWPORT), false);
});

test('targeting: media the user is watching does capture shortcuts', () => {
  // Playing with sound.
  assert.equal(core.isEligible(media({ paused: false }), VIEWPORT), true);
  assert.equal(core.isEligible(media({ kind: 'audio', paused: false }), VIEWPORT), true);
  // A big on-screen player, even before it has been played or while muted.
  assert.equal(core.isEligible(media({ inViewport: true, visibleArea: 854 * 480 }), VIEWPORT), true);
  assert.equal(core.isEligible(media({ paused: false, muted: true, inViewport: true, visibleArea: 854 * 480 }), VIEWPORT), true);
  // Something the user clicked on, while it is still on screen or playing.
  assert.equal(core.isEligible(media({ engaged: true, inViewport: true, visibleArea: 300 * 170 }), VIEWPORT), true);
  assert.equal(core.isEligible(media({ engaged: true, paused: false, muted: true }), VIEWPORT), true);
  // ...but not once it is paused and scrolled away.
  assert.equal(core.isEligible(media({ engaged: true, inViewport: false }), VIEWPORT), false);
  // Paused audio the user was listening to.
  assert.equal(core.isEligible(media({ kind: 'audio', engaged: true, currentTime: 42 }), VIEWPORT), true);
  assert.equal(core.isEligible(media({ kind: 'audio', engaged: true, currentTime: 42, ended: true }), VIEWPORT), false);
  // Picture-in-picture and theater mode always count.
  assert.equal(core.isEligible(media({ pip: true }), VIEWPORT), true);
  assert.equal(core.isEligible(media({ theater: true }), VIEWPORT), true);
});

test('targeting: a medium video counts as prominent in a small window', () => {
  const video = media({ inViewport: true, visibleArea: 480 * 270 });
  assert.equal(core.isProminent(video, { width: 1440, height: 800 }), false);
  assert.equal(core.isProminent(video, { width: 700, height: 500 }), true);
});

test('targeting: ranking prefers audible playback, then hover, then recency', () => {
  const pick = (list, options) => {
    const candidates = list.map((item) => ({
      name: item.name,
      eligible: core.isEligible(item, VIEWPORT),
      rank: core.candidateRank(item)
    }));
    const best = core.pickCandidate(candidates, options);
    return best ? best.name : null;
  };

  const playingLoud = media({ name: 'loud', paused: false, engaged: true, lastActiveAt: 10 });
  const hoveredPaused = media({ name: 'hovered', engaged: true, hovered: true, inViewport: true, visibleArea: 9e5, lastActiveAt: 99 });
  const playingMuted = media({ name: 'muted', paused: false, muted: true, engaged: true, lastActiveAt: 50 });
  const olderPaused = media({ name: 'older', engaged: true, inViewport: true, visibleArea: 4e5, lastActiveAt: 5 });
  const newerPaused = media({ name: 'newer', engaged: true, inViewport: true, visibleArea: 1e5, lastActiveAt: 8 });
  const ambient = media({ name: 'ambient', paused: false, muted: true, loop: true, inViewport: true, visibleArea: 5e5 });

  assert.equal(pick([hoveredPaused, playingLoud]), 'loud');
  assert.equal(pick([playingMuted, hoveredPaused]), 'hovered');
  assert.equal(pick([olderPaused, newerPaused]), 'newer');
  assert.equal(pick([ambient]), null, 'nothing eligible means shortcuts pass through');
  assert.equal(pick([ambient], { explicit: true }), 'ambient', 'the popup can still control it');
  assert.equal(pick([ambient, olderPaused], { explicit: true }), 'older', 'eligible media beats ineligible for explicit actions');
  assert.equal(pick([]), null);
});

test('disposer runs cleanups once, in reverse order', () => {
  const calls = [];
  const disposer = core.createDisposer();
  disposer.add(() => calls.push('a'));
  disposer.add(() => { throw new Error('ignored'); });
  disposer.add(() => calls.push('b'));
  disposer.dispose();
  disposer.dispose();
  assert.deepEqual(calls, ['b', 'a']);

  disposer.add(() => calls.push('late'));
  assert.deepEqual(calls, ['b', 'a', 'late'], 'cleanups added after disposal run immediately');
});

test('throttle reports the start of a burst immediately and its end once', (t) => {
  // A simulated clock: real timers can run late on a busy machine.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
  let calls = 0;
  const throttled = core.throttle(() => { calls += 1; }, 60);

  throttled();
  throttled();
  t.mock.timers.tick(1);
  assert.equal(calls, 1, 'first call runs straight away');

  t.mock.timers.tick(14);
  throttled();
  throttled();
  throttled();
  t.mock.timers.tick(40);
  assert.equal(calls, 1, 'second run waits out the interval');
  t.mock.timers.tick(10);
  assert.equal(calls, 2, 'the rest of the burst collapses into one run');
  t.mock.timers.tick(200);
  assert.equal(calls, 2, 'and runs only once');

  throttled();
  throttled.cancel();
  t.mock.timers.tick(200);
  assert.equal(calls, 2, 'cancel drops a pending run');
});

test('volume steps: 10% up to 100%, 25% above, clamped to 0..400%', () => {
  const walk = (from, direction, steps) => {
    const out = [];
    let level = from;
    for (let i = 0; i < steps; i += 1) {
      level = core.stepVolume(level, direction);
      out.push(level);
    }
    return out;
  };

  assert.deepEqual(walk(1, -1, 11), [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0, 0], 'down to silent, then stays');
  assert.deepEqual(walk(0, 1, 11), [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.25], 'back up, then into the boost');
  assert.deepEqual(walk(3.5, 1, 3), [3.75, 4, 4], 'stops at 400%');
  assert.deepEqual(walk(1.5, -1, 3), [1.25, 1, 0.9], 'boost comes down to 100% before the fine steps');

  // A level set by the site's own slider snaps onto the grid.
  assert.equal(core.stepVolume(0.37, 1), 0.5);
  assert.equal(core.stepVolume(0.37, -1), 0.3);
  assert.equal(core.stepVolume(0.96, 1), 1, 'never overshoots 100% from below');
  assert.equal(core.stepVolume(1.1, -1), 1, 'never undershoots 100% from above');
});
