/*
 * Velocity Player - service worker.
 *
 * Content scripts run once per frame and cannot see each other, so the worker
 * keeps a small picture of every tab: which frames have media, which one holds
 * "the" video, and whether one is in theater mode. It uses that to
 *   - forward a shortcut pressed in one frame to the frame with the video,
 *   - drive the toolbar badge and the popup,
 *   - authorise a parent frame to stretch an <iframe> for theater mode.
 *
 * The worker can be shut down at any moment, so the picture lives in
 * chrome.storage.session and is reloaded on wake-up.
 */
importScripts('../shared/core.js');

const core = self.VelocityPlayer.core;

// Keep in sync with content_scripts[0].js in manifest.json.
const CONTENT_SCRIPT_FILES = [
  'src/shared/core.js',
  'src/content/dom-utils.js',
  'src/content/storage-bridge.js',
  'src/content/media-detector.js',
  'src/content/speed-controller.js',
  'src/content/audio-engine.js',
  'src/content/video-display.js',
  'src/content/loop-controller.js',
  'src/content/screenshot.js',
  'src/content/cast-source.js',
  'src/content/cast-sender.js',
  'src/content/overlay-ui.js',
  'src/content/shortcut-handler.js',
  'src/content/main.js'
];

const TOKEN_TTL_MS = 5000;

const tabs = new Map(); // tabId -> { frames: Map<frameId, frame>, primaryFrameId, bestFrameId, theaterFrameId }
const frameTokens = new Map(); // token -> { tabId, frameId, expand, expires, usedBy }
let hydration = null;

// ---------------------------------------------------------------------------
// Tab state
// ---------------------------------------------------------------------------

function hydrate() {
  if (!hydration) {
    hydration = chrome.storage.session.get(null).then((stored) => {
      for (const [key, value] of Object.entries(stored || {})) {
        if (!key.startsWith('tab:') || !value || !Array.isArray(value.frames)) {
          continue;
        }
        const state = createTabState();
        for (const [frameId, frame] of value.frames) {
          state.frames.set(frameId, frame);
        }
        recompute(state);
        tabs.set(Number(key.slice(4)), state);
      }
    }).catch(() => {});
  }
  return hydration;
}

function createTabState() {
  return { frames: new Map(), primaryFrameId: null, bestFrameId: null, theaterFrameId: null };
}

function persist(tabId) {
  const state = tabs.get(tabId);
  const key = `tab:${tabId}`;
  const done = !state || state.frames.size === 0
    ? chrome.storage.session.remove(key)
    : chrome.storage.session.set({ [key]: { frames: [...state.frames.entries()] } });
  done.catch(() => {});
  if (state && state.frames.size === 0) {
    tabs.delete(tabId);
  }
}

function candidatesOf(state) {
  const candidates = [];
  for (const [frameId, frame] of state.frames) {
    if (frame.media) {
      candidates.push({ frameId, eligible: !!frame.media.eligible, rank: frame.media.rank });
    }
  }
  return candidates;
}

// Frames with media, best first. Without `explicit`, only frames whose media
// currently captures keyboard shortcuts.
function rankedFrameIds(state, { explicit }) {
  if (!state) {
    return [];
  }
  return candidatesOf(state)
    .filter((candidate) => explicit || candidate.eligible)
    .sort((a, b) => {
      if (a.eligible !== b.eligible) {
        return a.eligible ? -1 : 1;
      }
      return core.compareRanks(b.rank, a.rank);
    })
    .map((candidate) => candidate.frameId);
}

// Returns true when what frames need to know (primary / theater frame) changed.
function recompute(state) {
  const candidates = candidatesOf(state);
  const primary = core.pickCandidate(candidates, { explicit: false });
  const best = core.pickCandidate(candidates, { explicit: true });

  let theaterFrameId = null;
  for (const [frameId, frame] of state.frames) {
    if (frame.theater) {
      theaterFrameId = frameId;
    }
  }

  const primaryFrameId = primary ? primary.frameId : null;
  const changed = state.primaryFrameId !== primaryFrameId || state.theaterFrameId !== theaterFrameId;
  state.primaryFrameId = primaryFrameId;
  state.bestFrameId = best ? best.frameId : null;
  state.theaterFrameId = theaterFrameId;
  return changed;
}

function syncPayload(state) {
  return {
    primaryFrameId: state ? state.primaryFrameId : null,
    theaterFrameId: state ? state.theaterFrameId : null
  };
}

function broadcast(tabId) {
  const state = tabs.get(tabId);
  chrome.tabs.sendMessage(tabId, { type: 'VP_TAB_SYNC', ...syncPayload(state) }).catch(() => {});
}

function commit(tabId, { forceBroadcast = false } = {}) {
  const state = tabs.get(tabId);
  const changed = state ? recompute(state) : true;
  if (changed || forceBroadcast) {
    broadcast(tabId);
  }
  updateBadge(tabId);
  persist(tabId);
}

function dropFrame(tabId, frameId) {
  const state = tabs.get(tabId);
  if (state && state.frames.delete(frameId)) {
    commit(tabId);
  }
}

function sanitizeMedia(media) {
  if (!media || typeof media !== 'object') {
    return null;
  }
  const rank = Array.isArray(media.rank) ? media.rank.slice(0, 8).map((value) => Number(value) || 0) : [];
  return {
    eligible: !!media.eligible,
    rank,
    rate: core.clampRate(media.rate),
    kind: media.kind === 'audio' ? 'audio' : 'video',
    count: Math.max(1, Number(media.count) || 1),
    videoCount: Math.max(0, Number(media.videoCount) || 0)
  };
}

// Resolves to the frame's reply, or undefined when nothing is listening there
// (the document is gone, or the page cannot run content scripts).
async function sendToFrame(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch (_error) {
    return undefined;
  }
}

// Drops records of documents that no longer exist. Frames normally say
// goodbye from pagehide, but that message is best effort.
async function pruneDeadFrames(tabId) {
  const state = tabs.get(tabId);
  if (!state) {
    return;
  }

  const checks = [...state.frames.entries()].map(async ([frameId, frame]) => {
    try {
      const options = frame.documentId ? { documentId: frame.documentId } : { frameId };
      const reply = await chrome.tabs.sendMessage(tabId, { type: 'VP_PING' }, options);
      return reply && reply.alive ? null : frameId;
    } catch (_error) {
      return frameId;
    }
  });

  const dead = (await Promise.all(checks)).filter((frameId) => frameId !== null);
  const current = tabs.get(tabId);
  if (!current || dead.length === 0) {
    return;
  }
  for (const frameId of dead) {
    current.frames.delete(frameId);
  }
  commit(tabId);
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

function updateBadge(tabId) {
  const state = tabs.get(tabId);
  let text = '';
  let color = '#2563eb';

  if (state) {
    const top = state.frames.get(0);
    const best = state.bestFrameId !== null ? state.frames.get(state.bestFrameId) : null;
    if (top && top.blocked) {
      text = 'OFF';
      color = '#5f6368';
    } else if (state.theaterFrameId !== null) {
      text = 'FW';
      color = '#d97706';
    } else if (best && best.media) {
      text = core.ratesEqual(best.media.rate, 1) ? '▶' : badgeRate(best.media.rate);
    }
  }

  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (text) {
    chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  }
}

// The badge has room for about four characters.
function badgeRate(rate) {
  const text = String(core.round(rate, 2));
  return text.length <= 3 ? `${text}×` : text.slice(0, 4);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const handlers = {
  // A frame reporting the state of its media.
  VP_FRAME_STATE(message, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId !== 'number' || (sender.documentLifecycle && sender.documentLifecycle !== 'active')) {
      return null;
    }

    let state = tabs.get(tabId);
    if (!state) {
      state = createTabState();
      tabs.set(tabId, state);
    }

    const frame = {
      documentId: sender.documentId || null,
      media: sanitizeMedia(message.media),
      theater: !!message.theater,
      blocked: !!message.blocked
    };
    if (frame.media || frame.theater || (sender.frameId === 0 && frame.blocked)) {
      state.frames.set(sender.frameId, frame);
    } else {
      state.frames.delete(sender.frameId);
    }

    commit(tabId);
    return { frameId: sender.frameId, ...syncPayload(tabs.get(tabId)) };
  },

  VP_FRAME_GONE(_message, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId === 'number') {
      dropFrame(tabId, sender.frameId);
    }
    return null;
  },

  // A frame without (the right) media asking where the tab's media is.
  VP_GET_SYNC(_message, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId !== 'number') {
      return null;
    }
    return { frameId: sender.frameId, ...syncPayload(tabs.get(tabId)) };
  },

  // Before casting: which of the streams this page requested can a cast
  // device load by itself, and which one is the video being watched?
  async VP_CAST_PROBE(message, sender) {
    if (!sender.tab) {
      return null;
    }
    const urls = (Array.isArray(message.urls) ? message.urls : [])
      .filter((url) => typeof url === 'string' && url.length <= 4096 && /^https?:\/\//i.test(url))
      .slice(0, CAST_PROBE_LIMIT);
    const streams = await Promise.all(urls.map((url) => core.inspectStream(url, CAST_DEVICE_FETCH)));
    const pick = core.pickStream(streams, message.duration === 'live' ? Infinity : Number(message.duration));
    return {
      stream: pick.stream,
      reason: pick.reason,
      // What each address answered, for the message shown when casting fails.
      checks: streams.map((stream) => (stream.ok ? (stream.drm ? 'protected' : 'ok') : stream.error))
    };
  },

  // A shortcut pressed in one frame, meant for the media in another.
  async VP_RELAY(message, sender) {
    const tabId = sender.tab && sender.tab.id;
    const state = typeof tabId === 'number' ? tabs.get(tabId) : null;
    if (!state || typeof message.action !== 'string') {
      return { handled: false };
    }

    const order = message.target === 'theater'
      ? [state.theaterFrameId]
      : rankedFrameIds(state, { explicit: false });

    for (const frameId of order) {
      if (frameId === null || frameId === sender.frameId) {
        continue;
      }
      const reply = await sendToFrame(tabId, frameId, {
        type: 'VP_COMMAND',
        action: message.action,
        args: message.args || {},
        explicit: false,
        source: 'key'
      });
      if (reply === undefined) {
        dropFrame(tabId, frameId);
        continue;
      }
      if (reply && reply.handled) {
        return { handled: true };
      }
    }
    return { handled: false };
  },

  // Theater mode inside an <iframe>: see the note in content/main.js.
  VP_FRAME_TOKEN(message, sender) {
    const tabId = sender.tab && sender.tab.id;
    if (typeof tabId !== 'number' || sender.frameId === 0) {
      return null;
    }

    const now = Date.now();
    for (const [token, entry] of frameTokens) {
      if (entry.expires < now) {
        frameTokens.delete(token);
      }
    }

    const token = crypto.randomUUID().replace(/-/g, '');
    frameTokens.set(token, {
      tabId,
      frameId: sender.frameId,
      expand: !!message.expand,
      expires: now + TOKEN_TTL_MS,
      usedBy: new Set()
    });
    return { token };
  },

  VP_FRAME_TOKEN_CHECK(message, sender) {
    const tabId = sender.tab && sender.tab.id;
    const entry = frameTokens.get(message.token);
    if (
      !entry || entry.tabId !== tabId || entry.expires < Date.now() ||
      entry.frameId === sender.frameId || entry.usedBy.has(sender.frameId)
    ) {
      return { valid: false };
    }
    // Each ancestor on the way up may use it once.
    entry.usedBy.add(sender.frameId);
    return { valid: true, expand: entry.expand };
  },

  // The popup asking which frame to talk to, and what state it is in.
  async VP_POPUP_STATE(message) {
    const tabId = message.tabId;
    if (typeof tabId !== 'number') {
      return { reachable: false };
    }

    await pruneDeadFrames(tabId);

    for (const frameId of rankedFrameIds(tabs.get(tabId), { explicit: true })) {
      const state = await sendToFrame(tabId, frameId, { type: 'VP_DESCRIBE' });
      if (state === undefined) {
        dropFrame(tabId, frameId);
        continue;
      }
      if (state && state.hasMedia) {
        return { reachable: true, frameId, state };
      }
    }

    // Nothing has reported media; the top frame can still say whether the
    // site is blocked, and it is the frame to try if media appears.
    const top = await sendToFrame(tabId, 0, { type: 'VP_DESCRIBE' });
    if (top === undefined || top === null) {
      return { reachable: false };
    }
    return { reachable: true, frameId: 0, state: top };
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && typeof message.type === 'string' ? handlers[message.type] : null;
  if (!handler || sender.id !== chrome.runtime.id) {
    return false;
  }

  hydrate()
    .then(() => handler(message, sender))
    .then(
      (result) => sendResponse(result === undefined ? null : result),
      (error) => {
        console.warn('Velocity Player: message handler failed', message.type, error);
        sendResponse(null);
      }
    );
  return true;
});

// ---------------------------------------------------------------------------
// Casting: checking a stream the way a cast device would meet it
//
// A cast device fetches the stream by itself: no cookies from this browser
// and no page around it. The check (core.inspectStream) asks for it the same
// way and only reads enough to tell what it is. The page learns nothing from
// this but the handful of facts returned.
// ---------------------------------------------------------------------------

const CAST_PROBE_LIMIT = 8;
// Asked the way a cast device asks: no cookies and no page behind the request.
const CAST_DEVICE_FETCH = { credentials: 'omit', referrerPolicy: 'no-referrer' };

// ---------------------------------------------------------------------------
// Toolbar command
// ---------------------------------------------------------------------------

chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-fullwindow') {
    toggleTheaterInActiveTab().catch((error) => {
      console.warn('Velocity Player: theater command failed', error);
    });
  }
});

async function toggleTheaterInActiveTab() {
  await hydrate();
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    return;
  }

  const command = { type: 'VP_COMMAND', action: 'toggleTheater', args: {}, explicit: true, source: 'command' };
  const attempt = async () => {
    const state = tabs.get(tab.id);
    const order = [];
    if (state && state.theaterFrameId !== null) {
      // Already on somewhere: the same command turns it off there.
      order.push(state.theaterFrameId);
    }
    order.push(...rankedFrameIds(state, { explicit: true }), 0);

    let reachable = false;
    for (const frameId of new Set(order)) {
      const reply = await sendToFrame(tab.id, frameId, command);
      if (reply !== undefined) {
        reachable = true;
      }
      if (reply && reply.handled) {
        return 'handled';
      }
    }
    return reachable ? 'nothing' : 'unreachable';
  };

  if (await attempt() === 'unreachable') {
    // No content script in this tab yet (it was open before the extension
    // was installed and injection was not possible at that point).
    if (await injectContentScripts(tab.id)) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      await attempt();
    }
  }
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  hydrate().then(() => {
    tabs.delete(tabId);
    chrome.storage.session.remove(`tab:${tabId}`).catch(() => {});
    for (const [token, entry] of frameTokens) {
      if (entry.tabId === tabId) {
        frameTokens.delete(token);
      }
    }
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'complete') {
    return;
  }
  hydrate().then(() => {
    if (tabs.has(tabId)) {
      // A navigation finished: make sure we are not holding on to frames of
      // the previous page (which would leave a stale badge behind).
      pruneDeadFrames(tabId);
    }
  });
});

chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  hydrate().then(() => {
    tabs.delete(removedTabId);
    chrome.storage.session.remove(`tab:${removedTabId}`).catch(() => {});
    chrome.tabs.sendMessage(addedTabId, { type: 'VP_REPORT' }).catch(() => {});
  });
});

// ---------------------------------------------------------------------------
// Install / update / enable
// ---------------------------------------------------------------------------

async function injectContentScripts(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: CONTENT_SCRIPT_FILES,
      injectImmediately: true
    });
    return true;
  } catch (_error) {
    // Pages extensions may not touch (chrome://, the Web Store, ...).
    return false;
  }
}

// Tabs that were already open keep running the previous copy of the content
// scripts (or none at all) after an install, update or re-enable. Injecting
// the current copy means nobody has to reload their tabs; a copy that is
// already running and still connected simply declines the newcomer.
async function injectIntoOpenTabs() {
  const openTabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  await Promise.allSettled(
    openTabs
      .filter((tab) => typeof tab.id === 'number' && !tab.discarded && tab.status !== 'unloaded')
      .map((tab) => injectContentScripts(tab.id))
  );
}

// storage.session is wiped when the extension is installed, updated, reloaded
// or re-enabled and when the browser starts, which makes it a reliable marker
// for "first run of this worker since any of those".
async function runOncePerSession() {
  try {
    const { booted } = await chrome.storage.session.get('booted');
    if (booted) {
      return;
    }
    await chrome.storage.session.set({ booted: true });
    await injectIntoOpenTabs();
  } catch (error) {
    console.warn('Velocity Player: start-up injection failed', error);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  migrateStorage().catch((error) => {
    console.warn('Velocity Player: settings migration failed', error);
  });
});

// Version 1.0 stored a few fields that no longer exist and two top-level keys
// that were never written to.
async function migrateStorage() {
  const stored = await chrome.storage.local.get(['global', 'sites', 'positions']);
  if (stored.global !== undefined) {
    await chrome.storage.local.set({ global: core.normalizeSettings(stored.global) });
  }
  if (stored.sites !== undefined || stored.positions !== undefined) {
    await chrome.storage.local.remove(['sites', 'positions']);
  }
}

runOncePerSession();
