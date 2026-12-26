/*
 * Velocity Player - shared core.
 *
 * Pure logic with no dependency on extension APIs, loaded by every context
 * (content scripts, service worker, popup, options) and by the unit tests.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});

  // ---------------------------------------------------------------------------
  // Shortcuts
  // ---------------------------------------------------------------------------

  // `repeat: true` means holding the key keeps firing the action. Everything
  // else fires once per key press, so holding F does not strobe theater mode.
  const SHORTCUT_ACTIONS = Object.freeze([
    { id: 'speedUp', label: 'Speed up', group: 'Speed', repeat: true, combo: 'KeyS' },
    { id: 'speedDown', label: 'Slow down', group: 'Speed', repeat: true, combo: 'KeyA' },
    { id: 'resetSpeed', label: 'Reset to 1×', group: 'Speed', repeat: false, combo: 'KeyD' },
    { id: 'toggleSpeed', label: 'Toggle preferred speed', group: 'Speed', repeat: false, combo: 'KeyZ' },
    { id: 'rewind', label: 'Rewind', group: 'Seeking', repeat: true, combo: 'ArrowLeft' },
    { id: 'advance', label: 'Skip forward', group: 'Seeking', repeat: true, combo: 'ArrowRight' },
    { id: 'prevFrame', label: 'Previous frame', group: 'Seeking', repeat: true, combo: 'Comma' },
    { id: 'nextFrame', label: 'Next frame', group: 'Seeking', repeat: true, combo: 'Period' },
    { id: 'toggleLoop', label: 'A–B loop (start / end / clear)', group: 'Seeking', repeat: false, combo: 'KeyR' },
    { id: 'toggleFullWindow', label: 'Theater mode', group: 'View', repeat: false, combo: 'KeyF' },
    { id: 'togglePictureInPicture', label: 'Picture in picture', group: 'View', repeat: false, combo: 'KeyP' },
    { id: 'screenshot', label: 'Save a screenshot', group: 'View', repeat: false, combo: 'KeyX' },
    { id: 'toggleCast', label: 'Cast to a device', group: 'View', repeat: false, combo: 'Shift+KeyC' },
    // Only takes the key while a cast is running; otherwise it is the page's.
    { id: 'castPlayPause', label: 'Play / pause on the cast device', group: 'View', repeat: false, combo: 'Space' },
    { id: 'toggleOverlay', label: 'Show / hide on-video controls', group: 'View', repeat: false, combo: 'KeyV' },
    { id: 'boostVolumeUp', label: 'Volume up (to 400%)', group: 'Audio', repeat: true, combo: 'KeyQ' },
    { id: 'boostVolumeDown', label: 'Volume down (to 0%)', group: 'Audio', repeat: true, combo: 'KeyW' }
  ]);

  const ACTION_BY_ID = new Map(SHORTCUT_ACTIONS.map((action) => [action.id, action]));

  const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];

  const MODIFIER_CODES = new Set([
    'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
    'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock', 'NumLock', 'ScrollLock',
    'Fn', 'FnLock', 'ContextMenu'
  ]);

  const KEY_LABELS = {
    ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
    Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'",
    BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Backquote: '`',
    Space: 'Space', Enter: 'Enter', Escape: 'Esc', Tab: 'Tab', Backspace: 'Backspace',
    Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'Page Up', PageDown: 'Page Down',
    Insert: 'Insert', NumpadAdd: 'Num +', NumpadSubtract: 'Num -', NumpadMultiply: 'Num *',
    NumpadDivide: 'Num /', NumpadDecimal: 'Num .', NumpadEnter: 'Num Enter',
    IntlBackslash: '\\', IntlRo: 'Ro', IntlYen: '¥'
  };

  function isModifierCode(code) {
    return MODIFIER_CODES.has(code);
  }

  // Canonical form is "Ctrl+Alt+Shift+Meta+<KeyboardEvent.code>" with unused
  // modifiers left out. A bare code such as "KeyS" (the format older versions
  // stored) is already canonical.
  function normalizeCombo(value) {
    if (typeof value !== 'string') {
      return '';
    }

    const parts = value.split('+').map((part) => part.trim()).filter(Boolean);
    if (parts.length === 0) {
      return '';
    }

    const code = parts[parts.length - 1];
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(code) || isModifierCode(code) || MODIFIER_ORDER.includes(code)) {
      return '';
    }

    const modifiers = new Set();
    for (const part of parts.slice(0, -1)) {
      const lower = part.toLowerCase();
      if (lower === 'ctrl' || lower === 'control') {
        modifiers.add('Ctrl');
      } else if (lower === 'alt' || lower === 'option') {
        modifiers.add('Alt');
      } else if (lower === 'shift') {
        modifiers.add('Shift');
      } else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'win') {
        modifiers.add('Meta');
      } else {
        return '';
      }
    }

    return [...MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier)), code].join('+');
  }

  // Returns '' for events that cannot be a shortcut on their own (a modifier
  // being pressed, or a key with no physical code such as IME input).
  function comboFromEvent(event) {
    const code = event && event.code;
    if (!code || isModifierCode(code)) {
      return '';
    }

    const parts = [];
    if (event.ctrlKey) {
      parts.push('Ctrl');
    }
    if (event.altKey) {
      parts.push('Alt');
    }
    if (event.shiftKey) {
      parts.push('Shift');
    }
    if (event.metaKey) {
      parts.push('Meta');
    }
    parts.push(code);
    return parts.join('+');
  }

  function comboHasModifier(combo) {
    return typeof combo === 'string' && combo.includes('+');
  }

  function comboCode(combo) {
    const normalized = normalizeCombo(combo);
    return normalized ? normalized.split('+').pop() : '';
  }

  function keyLabel(code) {
    if (!code) {
      return '';
    }
    if (KEY_LABELS[code]) {
      return KEY_LABELS[code];
    }
    if (/^Key[A-Z]$/.test(code)) {
      return code.slice(3);
    }
    if (/^Digit[0-9]$/.test(code)) {
      return code.slice(5);
    }
    if (/^Numpad[0-9]$/.test(code)) {
      return `Num ${code.slice(6)}`;
    }
    return code;
  }

  function formatCombo(combo, { mac = false } = {}) {
    const normalized = normalizeCombo(combo);
    if (!normalized) {
      return '';
    }

    const parts = normalized.split('+');
    const code = parts.pop();
    const symbols = mac
      ? { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' }
      : { Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' };
    const labels = parts.map((part) => symbols[part]);
    labels.push(keyLabel(code));
    return mac ? labels.join('') : labels.join('+');
  }

  // combo -> action id. When two actions share a combo the first one in
  // SHORTCUT_ACTIONS order wins, which is also what the options page shows.
  function buildShortcutMap(shortcuts) {
    const map = new Map();
    for (const action of SHORTCUT_ACTIONS) {
      const combo = normalizeCombo(shortcuts && shortcuts[action.id]);
      if (combo && !map.has(combo)) {
        map.set(combo, action.id);
      }
    }
    return map;
  }

  function findShortcutConflicts(shortcuts) {
    const seen = new Map();
    const conflicts = [];
    for (const action of SHORTCUT_ACTIONS) {
      const combo = normalizeCombo(shortcuts && shortcuts[action.id]);
      if (!combo) {
        continue;
      }
      if (seen.has(combo)) {
        conflicts.push({ combo, first: seen.get(combo), second: action.id });
      } else {
        seen.set(combo, action.id);
      }
    }
    return conflicts;
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  const REMEMBER_MODES = ['site', 'global', 'off'];

  const DEFAULT_SHORTCUTS = Object.freeze(
    Object.fromEntries(SHORTCUT_ACTIONS.map((action) => [action.id, action.combo]))
  );

  const DEFAULT_SETTINGS = Object.freeze({
    speedEnabled: true,
    fullWindowEnabled: true,
    overlayEnabled: true,
    overlayBadge: true,
    hudEnabled: true,
    preservesPitch: true,
    rememberSpeed: 'site',
    speedStep: 0.1,
    seekStep: 10,
    preferredSpeed: 1.75,
    overlayTimeout: 2000,
    overlayPos: Object.freeze({ x: 0, y: 0 }),
    presets: Object.freeze([1, 1.5, 2]),
    blocklist: Object.freeze([]),
    shortcuts: DEFAULT_SHORTCUTS
  });

  const OVERLAY_POSITIONS = Object.freeze({
    'top-left': { x: 0, y: 0 },
    'top-center': { x: 0.5, y: 0 },
    'top-right': { x: 1, y: 0 },
    'middle-left': { x: 0, y: 0.5 },
    'middle-right': { x: 1, y: 0.5 },
    'bottom-left': { x: 0, y: 1 },
    'bottom-center': { x: 0.5, y: 1 },
    'bottom-right': { x: 1, y: 1 }
  });

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function toBoolean(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  function toNumber(value, fallback, min, max) {
    const number = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
    return Number.isFinite(number) ? clamp(number, min, max) : fallback;
  }

  function normalizePosition(value, fallback = null) {
    if (!isPlainObject(value)) {
      return fallback;
    }
    const x = Number(value.x);
    const y = Number(value.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return fallback;
    }
    return { x: round(clamp(x, 0, 1), 4), y: round(clamp(y, 0, 1), 4) };
  }

  function positionName(position) {
    const normalized = normalizePosition(position);
    if (!normalized) {
      return 'custom';
    }
    for (const [name, preset] of Object.entries(OVERLAY_POSITIONS)) {
      if (Math.abs(preset.x - normalized.x) < 0.01 && Math.abs(preset.y - normalized.y) < 0.01) {
        return name;
      }
    }
    return 'custom';
  }

  function normalizePresets(value) {
    const source = Array.isArray(value) ? value : [];
    const seen = new Set();
    const presets = [];
    for (const entry of source) {
      const number = Number(entry);
      if (!Number.isFinite(number) || number <= 0) {
        continue;
      }
      const rate = clampRate(number);
      if (!seen.has(rate)) {
        seen.add(rate);
        presets.push(rate);
      }
    }
    return presets.length > 0 ? presets.slice(0, 8) : [...DEFAULT_SETTINGS.presets];
  }

  function parsePresets(text) {
    return normalizePresets(String(text || '').split(/[\s,;]+/).filter(Boolean));
  }

  function normalizeShortcuts(value) {
    const source = isPlainObject(value) ? value : {};
    const shortcuts = {};
    for (const action of SHORTCUT_ACTIONS) {
      const stored = source[action.id];
      if (stored === '' || stored === null) {
        // Explicitly unassigned.
        shortcuts[action.id] = '';
      } else if (typeof stored === 'string') {
        shortcuts[action.id] = normalizeCombo(stored) || action.combo;
      } else {
        shortcuts[action.id] = action.combo;
      }
    }
    return shortcuts;
  }

  function normalizeBlocklist(value) {
    const source = Array.isArray(value) ? value : [];
    const seen = new Set();
    const result = [];
    for (const entry of source) {
      const host = typeof entry === 'string' ? parseHostEntry(entry) : '';
      if (host && !seen.has(host)) {
        seen.add(host);
        result.push(host);
      }
    }
    return result;
  }

  function normalizeSettings(raw) {
    const source = isPlainObject(raw) ? raw : {};
    return {
      speedEnabled: toBoolean(source.speedEnabled, DEFAULT_SETTINGS.speedEnabled),
      fullWindowEnabled: toBoolean(source.fullWindowEnabled, DEFAULT_SETTINGS.fullWindowEnabled),
      overlayEnabled: toBoolean(source.overlayEnabled, DEFAULT_SETTINGS.overlayEnabled),
      overlayBadge: toBoolean(source.overlayBadge, DEFAULT_SETTINGS.overlayBadge),
      hudEnabled: toBoolean(source.hudEnabled, DEFAULT_SETTINGS.hudEnabled),
      preservesPitch: toBoolean(source.preservesPitch, DEFAULT_SETTINGS.preservesPitch),
      rememberSpeed: REMEMBER_MODES.includes(source.rememberSpeed) ? source.rememberSpeed : DEFAULT_SETTINGS.rememberSpeed,
      speedStep: round(toNumber(source.speedStep, DEFAULT_SETTINGS.speedStep, 0.01, 2), 2),
      seekStep: round(toNumber(source.seekStep, DEFAULT_SETTINGS.seekStep, 1, 600), 2),
      preferredSpeed: clampRate(toNumber(source.preferredSpeed, DEFAULT_SETTINGS.preferredSpeed, MIN_RATE, MAX_RATE)),
      overlayTimeout: Math.round(toNumber(source.overlayTimeout, DEFAULT_SETTINGS.overlayTimeout, 500, 15000)),
      overlayPos: normalizePosition(source.overlayPos, { ...DEFAULT_SETTINGS.overlayPos }),
      presets: normalizePresets(source.presets),
      blocklist: normalizeBlocklist(source.blocklist),
      shortcuts: normalizeShortcuts(source.shortcuts)
    };
  }

  // Per-site overrides. Absent keys mean "use the global default", so an empty
  // object is equivalent to no record at all.
  function normalizeSite(raw) {
    const source = isPlainObject(raw) ? raw : {};
    const site = {};

    const speed = Number(source.speed);
    if (Number.isFinite(speed) && speed > 0) {
      site.speed = clampRate(speed);
    }
    if (source.overlayHidden === true) {
      site.overlayHidden = true;
    }
    const position = normalizePosition(source.overlayPos);
    if (position) {
      site.overlayPos = position;
    }
    return site;
  }

  function isEmptySite(site) {
    return Object.keys(normalizeSite(site)).length === 0;
  }

  // ---------------------------------------------------------------------------
  // Hosts
  // ---------------------------------------------------------------------------

  const SITE_KEY_PREFIX = 'site:';
  const LOCAL_SITE = 'local-files';

  function normalizeHost(hostname) {
    let host = String(hostname || '').trim().toLowerCase();
    host = host.replace(/\.+$/, '');
    if (host.startsWith('www.')) {
      host = host.slice(4);
    }
    return host;
  }

  // The key a site's settings are stored under. `www.` is ignored so that
  // www.example.com and example.com share a record.
  function siteKey(hostname) {
    return normalizeHost(hostname) || LOCAL_SITE;
  }

  function siteStorageKey(key) {
    return SITE_KEY_PREFIX + key;
  }

  function siteKeyFromStorageKey(storageKey) {
    return typeof storageKey === 'string' && storageKey.startsWith(SITE_KEY_PREFIX)
      ? storageKey.slice(SITE_KEY_PREFIX.length)
      : '';
  }

  function siteKeyFromUrl(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') {
        return LOCAL_SITE;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return '';
      }
      return siteKey(parsed.hostname);
    } catch (_error) {
      return '';
    }
  }

  // Accepts what people actually paste into a blocklist: a bare domain, a full
  // URL, "*.example.com", with or without www.
  function parseHostEntry(entry) {
    let value = String(entry || '').trim().toLowerCase();
    if (!value) {
      return '';
    }
    if (value === LOCAL_SITE) {
      return LOCAL_SITE;
    }
    value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    value = value.split(/[/?#]/)[0];
    value = value.replace(/^.*@/, '');
    if (!value.startsWith('[')) {
      value = value.replace(/:\d+$/, '');
    }
    value = value.replace(/^\*\./, '').replace(/^\.+/, '');
    value = normalizeHost(value);
    return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(value) || /^\[[0-9a-f:]+\]$/.test(value) ? value : '';
  }

  // Matches on a domain boundary: "netflix.com" covers www.netflix.com and
  // help.netflix.com but not notnetflix.com.
  function hostMatches(hostname, pattern) {
    const host = siteKey(hostname);
    const entry = parseHostEntry(pattern);
    if (!entry) {
      return false;
    }
    return host === entry || host.endsWith(`.${entry}`);
  }

  function isHostBlocked(hostnames, blocklist) {
    const hosts = (Array.isArray(hostnames) ? hostnames : [hostnames]).filter((host) => host !== null && host !== undefined);
    return (blocklist || []).some((pattern) => hosts.some((host) => hostMatches(host, pattern)));
  }

  // ---------------------------------------------------------------------------
  // Playback rate
  // ---------------------------------------------------------------------------

  const MIN_RATE = 0.1;
  const MAX_RATE = 16;

  function round(value, digits) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  }

  function clampRate(value) {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) {
      return 1;
    }
    return round(clamp(number, MIN_RATE, MAX_RATE), 2);
  }

  function stepRate(current, delta) {
    const base = Number(current);
    const step = Number(delta);
    const next = (Number.isFinite(base) && base > 0 ? base : 1) + (Number.isFinite(step) ? step : 0);
    // Stepping below the floor stops at the floor instead of snapping back to 1.
    return clampRate(Math.max(MIN_RATE, next));
  }

  function ratesEqual(a, b) {
    return Math.abs(Number(a) - Number(b)) < 0.005;
  }

  function formatRate(rate) {
    const number = Number(rate);
    return `${(Number.isFinite(number) && number > 0 ? number : 1).toFixed(2)}×`;
  }

  // Volume is one scale from 0 (silent) to MAX_VOLUME (400%). Up to 100% it is
  // the media element's own volume, in steps of 10%; above that it is a boost,
  // in steps of 25%.
  const MAX_VOLUME = 4;

  function stepVolume(current, direction) {
    const level = clamp(Number(current) || 0, 0, MAX_VOLUME);
    const snap = (value, step) => round(Math.round(value / step) * step, 2);
    if (direction > 0) {
      return level < 1 ? Math.min(1, snap(level + 0.1, 0.1)) : Math.min(MAX_VOLUME, snap(level + 0.25, 0.25));
    }
    return level > 1 ? Math.max(1, snap(level - 0.25, 0.25)) : Math.max(0, snap(level - 0.1, 0.1));
  }

  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const two = (value) => String(value).padStart(2, '0');
    return hours > 0 ? `${hours}:${two(minutes)}:${two(secs)}` : `${minutes}:${two(secs)}`;
  }

  // ---------------------------------------------------------------------------
  // Which media do keyboard shortcuts apply to?
  //
  // Single-key shortcuts are only worth stealing from the page when the user is
  // plausibly watching something. A media descriptor is a plain snapshot:
  //   { kind: 'video'|'audio', connected, paused, ended, readyState, muted,
  //     volume, loop, controls, currentTime, engaged, hovered, lastActiveAt,
  //     visibleArea, inViewport, pip, theater }
  // ---------------------------------------------------------------------------

  const PROMINENT_AREA = 640 * 360;
  const PROMINENT_MIN_AREA = 320 * 180;
  const PROMINENT_SHARE = 0.2;

  function isPlaying(media) {
    return !media.paused && !media.ended && media.readyState > 2;
  }

  function isAudible(media) {
    return !media.muted && media.volume > 0;
  }

  // Muted, looping, chrome-less video: an animated GIF in all but name
  // (hero backgrounds, chat GIFs, hover previews).
  function isGifLike(media) {
    return media.kind === 'video' && !!media.loop && !isAudible(media) && !media.controls;
  }

  function isProminent(media, viewport) {
    if (media.kind !== 'video' || !media.inViewport) {
      return false;
    }
    const area = media.visibleArea || 0;
    if (area >= PROMINENT_AREA) {
      return true;
    }
    const viewportArea = Math.max(1, (viewport && viewport.width * viewport.height) || 0);
    return area >= PROMINENT_MIN_AREA && area / viewportArea >= PROMINENT_SHARE;
  }

  function isEligible(media, viewport) {
    if (!media || !media.connected) {
      return false;
    }
    if (media.pip || media.theater) {
      return true;
    }

    if (media.engaged) {
      // Something the user has played with sound or interacted with stays a
      // target while it is playing or still on screen.
      if (isPlaying(media)) {
        return true;
      }
      if (media.kind === 'audio') {
        return media.currentTime > 0 && !media.ended;
      }
      return !!media.inViewport;
    }

    if (isGifLike(media)) {
      return false;
    }
    if (isPlaying(media) && isAudible(media)) {
      return true;
    }
    // A big on-screen video is the main content even before it is played.
    return isProminent(media, viewport);
  }

  // Higher is better, compared element by element.
  function candidateRank(media) {
    const playing = isPlaying(media);
    return [
      playing && isAudible(media) ? 1 : 0,
      media.hovered ? 1 : 0,
      playing ? 1 : 0,
      media.lastActiveAt || 0,
      Math.round(media.visibleArea || 0)
    ];
  }

  function compareRanks(a, b) {
    const length = Math.max(a.length, b.length);
    for (let index = 0; index < length; index += 1) {
      const delta = (a[index] || 0) - (b[index] || 0);
      if (delta !== 0) {
        return delta;
      }
    }
    return 0;
  }

  // Picks from [{ eligible, rank, ... }]. With `explicit` (popup, toolbar
  // command) the best media wins even if it would not capture shortcuts.
  function pickCandidate(candidates, { explicit = false } = {}) {
    let best = null;
    for (const candidate of candidates || []) {
      if (!candidate || (!explicit && !candidate.eligible)) {
        continue;
      }
      if (!best) {
        best = candidate;
        continue;
      }
      if (candidate.eligible !== best.eligible) {
        if (candidate.eligible) {
          best = candidate;
        }
        continue;
      }
      if (compareRanks(candidate.rank, best.rank) > 0) {
        best = candidate;
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------

  // Collects cleanup callbacks so a content-script instance can be torn down
  // completely (extension reload, site added to the blocklist, ...).
  function createDisposer() {
    const callbacks = [];
    let disposed = false;

    return {
      add(callback) {
        if (disposed) {
          try {
            callback();
          } catch (_error) {}
          return;
        }
        callbacks.push(callback);
      },
      on(target, type, handler, options) {
        target.addEventListener(type, handler, options);
        this.add(() => target.removeEventListener(type, handler, options));
      },
      dispose() {
        disposed = true;
        while (callbacks.length > 0) {
          const callback = callbacks.pop();
          try {
            callback();
          } catch (_error) {}
        }
      },
      get disposed() {
        return disposed;
      }
    };
  }

  function debounce(callback, wait) {
    let timer = null;
    const debounced = (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        callback(...args);
      }, wait);
    };
    debounced.cancel = () => {
      clearTimeout(timer);
      timer = null;
    };
    debounced.flush = (...args) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        callback(...args);
      }
    };
    return debounced;
  }

  // Runs `callback` right after the first call, then at most once per `wait`
  // for calls that keep arriving. Unlike debounce, a burst is reported at its
  // start (so state is never stale for long) and once more at its end.
  function throttle(callback, wait) {
    let timer = null;
    let lastRun = 0;
    const throttled = () => {
      if (timer !== null) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        lastRun = Date.now();
        callback();
      }, Math.max(0, lastRun + wait - Date.now()));
    };
    throttled.cancel = () => {
      clearTimeout(timer);
      timer = null;
    };
    return throttled;
  }

  // ---------------------------------------------------------------------------
  // Casting: working out what a cast device can load by itself
  // ---------------------------------------------------------------------------

  // Google's Default Media Receiver: the stock player app on every Chromecast.
  const CAST_APP_ID = 'CC1AD845';

  const FILE_TYPES = {
    mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
    ogv: 'video/ogg', ogg: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
    wav: 'audio/wav', flac: 'audio/flac', opus: 'audio/ogg'
  };

  function urlExtension(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      const match = /\.([a-z0-9]{2,5})$/i.exec(parsed.pathname);
      return match ? match[1].toLowerCase() : '';
    } catch (_error) {
      return null;
    }
  }

  // What a URL looks like it points at: an HLS or DASH manifest, a media file,
  // or nothing recognisable (null). Only http(s) URLs count: a device cannot
  // fetch a blob: or data: URL that lives inside this browser.
  function streamKindFromUrl(url) {
    const extension = urlExtension(url);
    if (extension === null) {
      return null;
    }
    if (extension === 'm3u8') {
      return 'hls';
    }
    if (extension === 'mpd') {
      return 'dash';
    }
    return Object.hasOwn(FILE_TYPES, extension) ? 'file' : null;
  }

  function castContentType(kind, url, hint) {
    if (kind === 'hls') {
      return 'application/x-mpegURL';
    }
    if (kind === 'dash') {
      return 'application/dash+xml';
    }
    const declared = String(hint || '').split(';')[0].trim().toLowerCase();
    if (/^(video|audio)\/[a-z0-9.+-]+$/.test(declared)) {
      return declared;
    }
    return FILE_TYPES[urlExtension(url) || ''] || 'video/mp4';
  }

  // Reads an HLS playlist. A master playlist lists its variants; a media
  // playlist gives the length, whether it is live, the segment format and
  // whether it is protected. Returns null for anything that is not HLS.
  function parseHlsPlaylist(text, baseUrl) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim());
    while (lines.length > 0 && lines[0] === '') {
      lines.shift();
    }
    if (!lines[0] || !lines[0].startsWith('#EXTM3U')) {
      return null;
    }
    // FairPlay and friends: only the site's own player can unlock these.
    const drm = lines.some((line) => (
      /^#EXT-X-(SESSION-)?KEY:/.test(line) && (/METHOD=SAMPLE-AES/.test(line) || /KEYFORMAT="(?!identity")/.test(line))
    ));

    if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'))) {
      const variants = [];
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index].startsWith('#EXT-X-STREAM-INF')) {
          continue;
        }
        const uri = lines.slice(index + 1).find((line) => line && !line.startsWith('#'));
        if (uri) {
          try {
            variants.push(new URL(uri, baseUrl).href);
          } catch (_error) {}
        }
      }
      return { type: 'master', variants, drm };
    }

    let duration = 0;
    let segments = 0;
    let fmp4 = false;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:')) {
        duration += Number.parseFloat(line.slice(8)) || 0;
        segments += 1;
      } else if (line.startsWith('#EXT-X-MAP')) {
        fmp4 = true;
      } else if (line && !line.startsWith('#') && /\.(m4s|mp4|cmfv|cmfa)(\?|$)/i.test(line)) {
        fmp4 = true;
      }
    }
    return {
      type: 'media',
      duration: round(duration, 3),
      segments,
      live: !lines.some((line) => line.startsWith('#EXT-X-ENDLIST')),
      fmp4,
      drm
    };
  }

  // "PT1H2M3.5S" -> seconds, or null.
  function parseIsoDuration(value) {
    const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(value || '').trim());
    if (!match || !match.slice(1).some((part) => part !== undefined)) {
      return null;
    }
    const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part) || 0);
    return round(days * 86400 + hours * 3600 + minutes * 60 + seconds, 3);
  }

  // Reads the few facts needed from a DASH manifest, or null if it is not one.
  function parseDashManifest(text) {
    const head = /<MPD[\s>][^>]*>?/.exec(String(text || ''));
    if (!head) {
      return null;
    }
    const duration = /mediaPresentationDuration\s*=\s*"([^"]+)"/.exec(head[0]);
    return {
      duration: duration ? parseIsoDuration(duration[1]) : null,
      live: /\btype\s*=\s*"dynamic"/.test(head[0]),
      drm: /<ContentProtection[\s>]/.test(text)
    };
  }

  // Chooses which of the streams a page requested belongs to the video being
  // cast. Pages fetch several (adverts, previews, one playlist per quality),
  // so the length is the tie-breaker: the stream as long as the video wins,
  // and among those an adaptive master playlist beats a single quality.
  // `streams` are in the order they were found. Returns { stream, reason }.
  function pickStream(streams, videoDuration) {
    const list = Array.isArray(streams) ? streams : [];
    const usable = list.filter((stream) => stream && stream.ok && !stream.drm);
    if (usable.length === 0) {
      let reason = 'none';
      if (list.some((stream) => stream && stream.drm)) {
        reason = 'drm';
      } else if (list.some((stream) => stream && stream.error === 'forbidden')) {
        reason = 'forbidden';
      } else if (list.length > 0) {
        reason = 'unreachable';
      }
      return { stream: null, reason };
    }

    const quality = (stream) => (stream.master || stream.kind === 'dash' || stream.kind === 'file' ? 0 : 1);
    const byQuality = (a, b) => quality(a) - quality(b);
    const length = Number(videoDuration);

    if (Number.isFinite(length) && length > 0) {
      const tolerance = Math.max(2, length * 0.02);
      const matching = usable.filter((stream) => (
        !stream.live && Number.isFinite(stream.duration) && Math.abs(stream.duration - length) <= tolerance
      ));
      if (matching.length > 0) {
        return { stream: [...matching].sort(byQuality)[0], reason: 'duration' };
      }
      // Nothing has a matching length: take one whose length is unknown
      // (a plain file) before one that is clearly something else.
      const unknown = usable.filter((stream) => !stream.live && !Number.isFinite(stream.duration));
      if (unknown.length > 0) {
        return { stream: [...unknown].sort(byQuality)[0], reason: 'unknown-length' };
      }
    } else if (length === Infinity) {
      const live = usable.filter((stream) => stream.live);
      if (live.length > 0) {
        return { stream: [...live].sort(byQuality)[0], reason: 'live' };
      }
    }
    return { stream: [...usable].sort(byQuality)[0], reason: 'first' };
  }

  const STREAM_CHECK_TIMEOUT_MS = 7000;
  const STREAM_CHECK_MAX_BYTES = 512 * 1024;

  async function readStart(response, limit) {
    if (!response.body || typeof response.body.getReader !== 'function') {
      return (await response.text()).slice(0, limit);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
    return text;
  }

  // Requests a stream URL and reads just enough to say what it is: the kind,
  // the length, whether it is live or protected. `fetchOptions` decides who
  // is asking: the service worker asks the way a cast device would (no
  // cookies, no referrer), a page asks the way its own player does.
  // Resolves { url, ok, kind, ... } and on failure { ok: false, error },
  // where error is 'forbidden', a status like 'http 404', 'network',
  // 'timeout' or 'not a stream'.
  async function inspectStream(url, fetchOptions = {}, depth = 0) {
    const info = { url, ok: false, kind: streamKindFromUrl(url) };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STREAM_CHECK_TIMEOUT_MS);
    try {
      const response = await fetch(url, { cache: 'no-store', ...fetchOptions, signal: controller.signal });
      if (!response.ok) {
        info.error = response.status === 401 || response.status === 403 ? 'forbidden' : `http ${response.status}`;
        return info;
      }

      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (/^(video|audio)\//.test(type) && !/mpegurl/.test(type)) {
        // A media file. The headers are all that is needed; the body is not read.
        info.kind = 'file';
        info.contentType = type;
        info.ok = true;
        return info;
      }

      const text = await readStart(response, STREAM_CHECK_MAX_BYTES);
      const hls = parseHlsPlaylist(text, response.url || url);
      if (hls) {
        info.kind = 'hls';
        info.drm = hls.drm;
        if (hls.type === 'media') {
          Object.assign(info, { duration: hls.duration, live: hls.live, fmp4: hls.fmp4, ok: true });
          return info;
        }
        info.master = true;
        const variant = depth === 0 && hls.variants[0] ? await inspectStream(hls.variants[0], fetchOptions, 1) : null;
        if (!variant || !variant.ok) {
          info.error = (variant && variant.error) || 'not a stream';
          info.drm = info.drm || !!(variant && variant.drm);
          return info;
        }
        Object.assign(info, {
          duration: variant.duration,
          live: variant.live,
          fmp4: variant.fmp4,
          drm: info.drm || !!variant.drm,
          ok: true
        });
        return info;
      }

      const dash = parseDashManifest(text);
      if (dash) {
        Object.assign(info, { kind: 'dash', duration: dash.duration, live: dash.live, drm: dash.drm, ok: true });
        return info;
      }

      if (info.kind === 'file') {
        // Named like a media file but served with a generic type.
        info.ok = true;
        return info;
      }
      info.error = 'not a stream';
      return info;
    } catch (error) {
      info.error = error && error.name === 'AbortError' ? 'timeout' : 'network';
      return info;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  // The "media" part of a Cast LOAD request for a stream.
  function castMediaInfo(stream, meta = {}) {
    const media = {
      contentId: stream.url,
      contentUrl: stream.url,
      contentType: castContentType(stream.kind, stream.url, stream.contentType),
      streamType: stream.live ? 'LIVE' : 'BUFFERED',
      metadata: { metadataType: 0, title: String(meta.title || '').slice(0, 200) }
    };
    if (meta.poster && /^https?:/i.test(meta.poster)) {
      media.metadata.images = [{ url: meta.poster }];
    }
    if (!stream.live && Number.isFinite(stream.duration) && stream.duration > 0) {
      media.duration = stream.duration;
    }
    if (stream.kind === 'hls' && stream.fmp4) {
      // The receiver assumes MPEG-TS segments unless told otherwise.
      media.hlsSegmentFormat = 'fmp4';
      media.hlsVideoSegmentFormat = 'fmp4';
    }
    return media;
  }

  const core = {
    SHORTCUT_ACTIONS,
    ACTION_BY_ID,
    DEFAULT_SHORTCUTS,
    DEFAULT_SETTINGS,
    OVERLAY_POSITIONS,
    REMEMBER_MODES,
    MIN_RATE,
    MAX_RATE,
    MAX_VOLUME,
    SITE_KEY_PREFIX,
    LOCAL_SITE,
    isModifierCode,
    normalizeCombo,
    comboFromEvent,
    comboHasModifier,
    comboCode,
    keyLabel,
    formatCombo,
    buildShortcutMap,
    findShortcutConflicts,
    normalizeSettings,
    normalizeSite,
    isEmptySite,
    normalizePosition,
    positionName,
    normalizePresets,
    parsePresets,
    normalizeHost,
    siteKey,
    siteStorageKey,
    siteKeyFromStorageKey,
    siteKeyFromUrl,
    parseHostEntry,
    hostMatches,
    isHostBlocked,
    clamp,
    round,
    clampRate,
    stepRate,
    ratesEqual,
    formatRate,
    stepVolume,
    formatTime,
    CAST_APP_ID,
    streamKindFromUrl,
    castContentType,
    parseHlsPlaylist,
    parseIsoDuration,
    parseDashManifest,
    pickStream,
    inspectStream,
    castMediaInfo,
    isPlaying,
    isAudible,
    isGifLike,
    isProminent,
    isEligible,
    candidateRank,
    compareRanks,
    pickCandidate,
    createDisposer,
    debounce,
    throttle
  };

  root.core = core;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = core;
  }
})();
