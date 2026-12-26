/*
 * Content-script entry point: wires the modules together for one frame and
 * talks to the service worker.
 */
(() => {
  const root = globalThis.VelocityPlayer;
  const core = root.core;
  const dom = root.dom;

  const HANDOVER_EVENT = 'velocity-player:handover';
  const HEARTBEAT_MS = 2500;
  const RECENT_INTERACTION_MS = 1500;
  const BOOST_STEP = 0.25;
  const FRAME_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
  const VIDEO_ONLY_ACTIONS = new Set(['toggleTheater', 'togglePip', 'stepFrame', 'screenshot']);

  function contextAlive() {
    try {
      return !!chrome.runtime && !!chrome.runtime.id;
    } catch (_error) {
      return false;
    }
  }

  // One live instance per frame. An instance that is still connected to its
  // extension cancels this event and the newcomer backs off; an orphan left
  // over from before an extension reload shuts itself down instead, so a
  // re-injected copy can take over without the page being reloaded.
  if (!window.dispatchEvent(new CustomEvent(HANDOVER_EVENT, { cancelable: true }))) {
    return;
  }

  const isTop = window.top === window;
  const siteKey = core.siteKey(topHostname());
  const ownHost = core.normalizeHost(window.location.hostname);

  let destroyed = false;
  let active = false; // false while the site is on the blocklist
  let blocked = false;
  let ready = false;
  let heartbeat = 0;

  let store = null;
  let detector = null;
  let speed = null;
  let audio = null;
  let display = null;
  let loop = null;
  let shots = null;
  let overlay = null;

  // What the service worker has told us about the rest of the tab.
  const tab = { selfFrameId: null, primaryFrameId: null, theaterFrameId: null };
  let reported = false;
  let lastReport = '';
  let frameExpandedAt = 0;
  let syncKnown = false;
  let syncAskedAt = 0;

  const shortcuts = root.shortcutHandler.createShortcutHandler({
    getSettings: () => (store ? store.getSettings() : core.DEFAULT_SETTINGS),
    isContextAlive: () => {
      if (contextAlive()) {
        return true;
      }
      destroy();
      return false;
    },
    dispatch: dispatchShortcut,
    onEscape: handleEscape
  });

  const scheduleReport = core.throttle(report, 80);

  // Registered synchronously at document_start, ahead of anything the page
  // adds, so the page's own hotkeys cannot run before ours.
  shortcuts.bind();
  window.addEventListener(HANDOVER_EVENT, onHandover);
  window.addEventListener('message', onWindowMessage, true);
  window.addEventListener('pagehide', onPageHide, true);
  window.addEventListener('pageshow', onPageShow, true);
  document.addEventListener('visibilitychange', onVisibilityChange, true);
  if (!isTop) {
    // See ensureSync().
    window.addEventListener('focus', ensureSync, true);
    document.addEventListener('pointerdown', ensureSync, { capture: true, passive: true });
  }
  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch (_error) {}

  store = root.storageBridge.createStore({ siteKey, onInvalidated: destroy });
  store.load().then(() => {
    if (destroyed) {
      return;
    }
    ready = true;
    shortcuts.refresh();
    store.subscribe(onStoreChange);
    applyBlockState();
    startHeartbeat();
    if (!isTop && document.hasFocus()) {
      ensureSync();
    }
  });

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  function topHostname() {
    if (window.top === window) {
      return window.location.hostname;
    }
    // ancestorOrigins works across origins; the last entry is the top page.
    try {
      const origins = window.location.ancestorOrigins;
      if (origins && origins.length > 0) {
        const top = origins[origins.length - 1];
        if (top && top !== 'null') {
          return new URL(top).hostname;
        }
      }
    } catch (_error) {}
    try {
      return window.top.location.hostname;
    } catch (_error) {
      return window.location.hostname;
    }
  }

  function applyBlockState() {
    const hosts = [siteKey];
    if (ownHost) {
      hosts.push(ownHost);
    }
    blocked = core.isHostBlocked(hosts, store.getSettings().blocklist);

    if (blocked && active) {
      stop();
    } else if (!blocked && !active) {
      start();
    }
    scheduleReport();
  }

  function start() {
    display = root.videoDisplay.createVideoDisplayController({
      onChange: ({ active: theaterOn }) => {
        if (theaterOn) {
          overlay?.raise();
        }
        overlay?.refresh();
        // The service worker must know about theater mode before any parent
        // frame is asked to make room for it.
        scheduleReport.cancel();
        report();
      },
      onFrameModeChange: (expand) => requestFrameMode(expand)
    });
    audio = root.audioEngine.createAudioEngine({
      onProblem: (media, message) => showHud(message, media, true)
    });
    loop = root.loopController.createLoopController();
    shots = root.screenshot.createScreenshotController();
    speed = root.speedController.createSpeedController({
      getSettings: store.getSettings,
      getRememberedSpeed: store.getRememberedSpeed,
      rememberSpeed: store.rememberSpeed,
      onRateChange: () => {
        overlay?.refresh();
        scheduleReport();
      }
    });
    overlay = root.overlayUI.createOverlayUI({
      getSettings: store.getSettings,
      getSite: store.getSite,
      isBlocked: () => blocked,
      isTheaterVideo: (video) => !!display && display.getVideo() === video,
      containerOf: (video) => detector.containerOf(video),
      actions: {
        adjustSpeed: (video, direction) => run('adjustSpeed', { delta: direction * store.getSettings().speedStep }, { media: video, source: 'overlay' }),
        resetSpeed: (video) => run('resetSpeed', {}, { media: video, source: 'overlay' }),
        toggleTheater: (video) => run('toggleTheater', {}, { media: video, source: 'overlay' }),
        hideOnSite: () => setOverlayHidden(true),
        savePosition: (position) => {
          store.updateSite({ overlayPos: position });
          overlay.refresh();
        }
      }
    });
    detector = root.mediaDetector.createMediaDetector({
      isOwnEvent: (event) => overlay.isOwnEvent(event),
      isTheaterVideo: (media) => display.getVideo() === media,
      onAdded: (media) => speed.attach(media),
      onRemoved: (media) => {
        speed.detach(media);
        loop.detach(media);
        overlay.forget(media);
        if (display.getVideo() === media) {
          display.deactivate();
        }
      },
      onChange: onMediaChange,
      onHover: (video) => overlay.setHover(video),
      onPointerActivity: (video) => overlay.pointerActivity(video)
    });

    active = true;
    detector.init();
  }

  function stop() {
    active = false;
    display?.destroy();
    detector?.destroy();
    overlay?.destroy();
    audio?.destroy();
    display = null;
    detector = null;
    overlay = null;
    audio = null;
    speed = null;
    loop = null;
    shots = null;
  }

  function destroy() {
    if (destroyed) {
      return;
    }
    destroyed = true;

    window.clearInterval(heartbeat);
    scheduleReport.cancel();
    try {
      stop();
    } catch (_error) {}
    shortcuts.destroy();
    store?.destroy();

    window.removeEventListener(HANDOVER_EVENT, onHandover);
    window.removeEventListener('message', onWindowMessage, true);
    window.removeEventListener('pagehide', onPageHide, true);
    window.removeEventListener('pageshow', onPageShow, true);
    document.removeEventListener('visibilitychange', onVisibilityChange, true);
    window.removeEventListener('focus', ensureSync, true);
    document.removeEventListener('pointerdown', ensureSync, { capture: true });
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch (_error) {}
  }

  function onHandover(event) {
    if (destroyed) {
      return;
    }
    if (contextAlive()) {
      event.preventDefault();
    } else {
      destroy();
    }
  }

  function startHeartbeat() {
    window.clearInterval(heartbeat);
    if (destroyed || document.visibilityState !== 'visible') {
      return;
    }
    heartbeat = window.setInterval(() => {
      if (!contextAlive()) {
        destroy();
        return;
      }
      // document.open() strips listeners from the window; put ours back.
      shortcuts.bind();
      window.addEventListener(HANDOVER_EVENT, onHandover);
      window.addEventListener('message', onWindowMessage, true);
    }, HEARTBEAT_MS);
  }

  function onVisibilityChange() {
    startHeartbeat();
  }

  function onPageHide() {
    if (!reported) {
      return;
    }
    lastReport = '';
    try {
      chrome.runtime.sendMessage({ type: 'VP_FRAME_GONE' }).catch(() => {});
    } catch (_error) {}
  }

  function onPageShow(event) {
    if (event.persisted) {
      // Back from the back/forward cache: the worker forgot about us, and
      // whatever we knew about the rest of the tab is out of date.
      lastReport = '';
      scheduleReport();
      syncKnown = false;
      ensureSync();
    }
  }

  function onStoreChange(changed) {
    if (destroyed) {
      return;
    }
    if (changed.settings) {
      shortcuts.refresh();
      applyBlockState();
      if (active) {
        speed.refresh(detector.getAll());
      }
    }
    if (active) {
      overlay.refresh();
    }
  }

  function onMediaChange() {
    if (!active) {
      return;
    }
    const target = detector.getTarget();
    overlay.setPrimary(target && target.tagName === 'VIDEO' ? target : null);
    overlay.refresh();
    scheduleReport();
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function pickMedia(name, context) {
    if (context.media) {
      return context.media;
    }
    const explicit = !!context.explicit;
    let media = detector.getTarget({ explicit });
    if (VIDEO_ONLY_ACTIONS.has(name) && (!media || media.tagName !== 'VIDEO')) {
      media = detector.getTarget({ explicit, videoOnly: true });
    }
    return media;
  }

  // Runs an action on this frame's media. Returns whether it applied, which
  // for keyboard shortcuts decides whether the key is taken from the page.
  function run(name, args = {}, context = {}) {
    if (!active || destroyed) {
      return false;
    }
    const settings = store.getSettings();

    if (name === 'exitTheater') {
      return display.deactivate();
    }
    if (name === 'toggleOverlay') {
      if (!settings.overlayEnabled) {
        return false;
      }
      setOverlayHidden(!store.getSite().overlayHidden);
      return true;
    }

    const media = pickMedia(name, context);
    if (!media) {
      return false;
    }
    const video = media.tagName === 'VIDEO' ? media : null;
    if (context.source && context.source !== 'key') {
      // Popup, toolbar command or the on-video bar: the user aimed at this one.
      detector.markEngaged(media);
    }

    let handled = true;
    switch (name) {
      case 'adjustSpeed':
        if (!settings.speedEnabled) {
          return false;
        }
        showHud(core.formatRate(speed.adjustRate(media, Number(args.delta) || 0)), media);
        break;
      case 'setSpeed':
        if (!settings.speedEnabled) {
          return false;
        }
        showHud(core.formatRate(speed.setRate(media, args.value)), media);
        break;
      case 'resetSpeed':
        if (!settings.speedEnabled) {
          return false;
        }
        showHud(core.formatRate(speed.resetRate(media)), media);
        break;
      case 'toggleSpeed':
        if (!settings.speedEnabled) {
          return false;
        }
        showHud(core.formatRate(speed.toggleRate(media)), media);
        break;
      case 'seek': {
        const delta = Number(args.delta) || 0;
        const time = speed.seek(media, delta);
        if (time === null) {
          return false;
        }
        showHud(`${delta < 0 ? '−' : '+'}${Math.abs(delta)}s  ·  ${core.formatTime(time)}`, media);
        break;
      }
      case 'stepFrame': {
        const time = speed.stepFrame(video, args.direction < 0 ? -1 : 1);
        if (time === null) {
          return false;
        }
        showHud(`${args.direction < 0 ? '◀' : '▶'}  ${time.toFixed(2)}s`, media);
        break;
      }
      case 'toggleTheater':
        if (!settings.fullWindowEnabled || !video) {
          return false;
        }
        handled = !!display.toggle(video);
        break;
      case 'togglePip':
        if (!video) {
          return false;
        }
        display.togglePictureInPicture(video).then((result) => {
          if (!result.ok) {
            showHud(result.message, media, true);
          }
        });
        break;
      case 'screenshot':
        if (!video) {
          return false;
        }
        shots.captureFrame(video).then((result) => showHud(result.message, media, !result.ok));
        break;
      case 'toggleLoop':
        showHud(describeLoop(loop.toggle(media)), media);
        break;
      case 'adjustBoost':
        audio.adjustBoost(media, Number(args.delta) || 0).then((result) => {
          showHud(result.ok ? `Volume ${Math.round(result.boost * 100)}%` : result.message, media, !result.ok);
        });
        break;
      default:
        return false;
    }

    overlay.refresh();
    scheduleReport();
    return handled;
  }

  function describeLoop(result) {
    switch (result.stage) {
      case 'start':
        return `Loop start  ${core.formatTime(result.start)}`;
      case 'loop':
        return `Looping  ${core.formatTime(result.start)} – ${core.formatTime(result.end)}`;
      case 'too-short':
        return 'Loop end must be after the start';
      default:
        return 'Loop off';
    }
  }

  function showHud(text, media, important = false) {
    if (!overlay) {
      return;
    }
    overlay.showHud(text, {
      video: media && media.tagName === 'VIDEO' ? media : null,
      important
    });
  }

  function setOverlayHidden(hidden) {
    store.updateSite({ overlayHidden: hidden ? true : null });
    overlay?.refresh();

    if (!hidden) {
      showHud('On-video controls shown', detector?.getTarget({ explicit: true }), true);
      return;
    }
    const combo = core.formatCombo(store.getSettings().shortcuts.toggleOverlay, { mac: isMac() });
    const hint = combo ? `Press ${combo} or use the toolbar button to bring them back.` : 'Use the toolbar button to bring them back.';
    showHud(`On-video controls hidden on ${siteKey}\n${hint}`, detector?.getTarget({ explicit: true }), true);
  }

  function isMac() {
    return /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');
  }

  // ---------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------

  function shortcutCall(actionId, settings) {
    switch (actionId) {
      case 'speedUp':
        return settings.speedEnabled ? ['adjustSpeed', { delta: settings.speedStep }] : null;
      case 'speedDown':
        return settings.speedEnabled ? ['adjustSpeed', { delta: -settings.speedStep }] : null;
      case 'resetSpeed':
        return settings.speedEnabled ? ['resetSpeed', {}] : null;
      case 'toggleSpeed':
        return settings.speedEnabled ? ['toggleSpeed', {}] : null;
      case 'rewind':
        return ['seek', { delta: -settings.seekStep }];
      case 'advance':
        return ['seek', { delta: settings.seekStep }];
      case 'prevFrame':
        return ['stepFrame', { direction: -1 }];
      case 'nextFrame':
        return ['stepFrame', { direction: 1 }];
      case 'toggleLoop':
        return ['toggleLoop', {}];
      case 'toggleFullWindow':
        return settings.fullWindowEnabled ? ['toggleTheater', {}] : null;
      case 'togglePictureInPicture':
        return ['togglePip', {}];
      case 'screenshot':
        return ['screenshot', {}];
      case 'toggleOverlay':
        return settings.overlayEnabled ? ['toggleOverlay', {}] : null;
      case 'boostVolumeUp':
        return ['adjustBoost', { delta: BOOST_STEP }];
      case 'boostVolumeDown':
        return ['adjustBoost', { delta: -BOOST_STEP }];
      default:
        return null;
    }
  }

  // Called for a key that matches a shortcut. Returning false leaves the key
  // to the page and the browser.
  function dispatchShortcut(actionId) {
    if (!ready || !active || destroyed) {
      return false;
    }
    const call = shortcutCall(actionId, store.getSettings());
    if (!call) {
      return false;
    }
    const [name, args] = call;

    const route = routeFor(name);
    if (route === 'local') {
      return run(name, args, { source: 'key' });
    }
    if (route === 'remote') {
      relay(name, args);
      return true;
    }
    if (!isTop) {
      ensureSync();
    }
    return false;
  }

  // Where should a shortcut go: media in this frame, the frame that holds the
  // tab's main media, or nowhere (nothing the user is watching)?
  function routeFor(name) {
    let local = pickMedia(name, {});
    if (!local) {
      // Before concluding there is nothing to act on, make sure media added
      // a moment ago has been noticed.
      detector.catchUp();
      local = pickMedia(name, {});
    }
    const elsewhere = tab.primaryFrameId !== null && tab.primaryFrameId !== tab.selfFrameId;

    if (local) {
      if (!elsewhere) {
        return 'local';
      }
      // The worker's view can lag a click by a moment; what the user just
      // touched here wins.
      return Date.now() - detector.getLastActiveAt(local) < RECENT_INTERACTION_MS ? 'local' : 'remote';
    }
    return elsewhere ? 'remote' : 'none';
  }

  function relay(name, args) {
    send({ type: 'VP_RELAY', action: name, args }).then((result) => {
      if (!result || !result.handled) {
        // The other frame is gone or had nothing after all.
        run(name, args, { source: 'key' });
      }
    });
  }

  function handleEscape() {
    if (!active) {
      return false;
    }
    if (display.isActive()) {
      display.deactivate();
      return true;
    }
    if (tab.theaterFrameId !== null && tab.theaterFrameId !== tab.selfFrameId) {
      send({ type: 'VP_RELAY', action: 'exitTheater', args: {}, target: 'theater' });
      return true;
    }
    if (display.hasExpandedFrame()) {
      display.collapseFrame();
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Service worker
  // ---------------------------------------------------------------------------

  function send(message) {
    if (destroyed) {
      return Promise.resolve(null);
    }
    if (!contextAlive()) {
      destroy();
      return Promise.resolve(null);
    }
    try {
      return chrome.runtime.sendMessage(message).catch((error) => {
        if (/context invalidated/i.test(String(error && error.message))) {
          destroy();
        }
        return null;
      });
    } catch (error) {
      if (/context invalidated/i.test(String(error && error.message))) {
        destroy();
      }
      return Promise.resolve(null);
    }
  }

  // A frame learns which frame holds the tab's media from the reply to its
  // own report, or from a broadcast when that changes. A frame with no media
  // never reports, and one that loaded after the last broadcast missed it, so
  // it would not know to forward shortcuts. Such a frame asks once, when the
  // user first clicks into it or focuses it. (Only sub-frames do this: the
  // top frame is there from the start and hears every broadcast, and asking
  // from every page would wake the service worker for nothing.)
  function ensureSync() {
    if (syncKnown || destroyed || !ready || Date.now() - syncAskedAt < 3000) {
      return;
    }
    syncAskedAt = Date.now();
    send({ type: 'VP_GET_SYNC' }).then(applySync);
  }

  function report() {
    if (destroyed || !ready) {
      return;
    }
    const media = active ? detector.getSummary() : null;
    const payload = {
      type: 'VP_FRAME_STATE',
      media,
      theater: active && display.isActive(),
      blocked,
      top: isTop
    };

    // Frames with nothing to say stay quiet, so ordinary pages never wake
    // the service worker.
    if (!media && !payload.theater && !(isTop && blocked) && !reported) {
      return;
    }
    const signature = JSON.stringify(payload);
    if (signature === lastReport) {
      return;
    }
    lastReport = signature;
    reported = true;
    send(payload).then(applySync);
  }

  function applySync(sync) {
    if (!sync || destroyed) {
      return;
    }
    syncKnown = true;
    if (typeof sync.frameId === 'number') {
      tab.selfFrameId = sync.frameId;
    }
    tab.primaryFrameId = typeof sync.primaryFrameId === 'number' ? sync.primaryFrameId : null;
    tab.theaterFrameId = typeof sync.theaterFrameId === 'number' ? sync.theaterFrameId : null;

    // The video that asked us to stretch its frame is gone.
    if (
      active && display.hasExpandedFrame() && tab.theaterFrameId === null &&
      Date.now() - frameExpandedAt > 1000
    ) {
      display.collapseFrame();
    }
  }

  function describe() {
    const all = active ? detector.getAll() : [];
    const media = active ? detector.getTarget({ explicit: true }) : null;
    return {
      ok: true,
      siteKey,
      blocked,
      hasMedia: all.length > 0,
      mediaCount: all.length,
      hasVideo: all.some((item) => item.tagName === 'VIDEO'),
      kind: media ? media.tagName.toLowerCase() : null,
      rate: media ? media.playbackRate : 1,
      paused: media ? media.paused : true,
      boost: media ? audio.getBoost(media) : 1,
      theater: active ? display.isActive() : false,
      pip: !!media && document.pictureInPictureElement === media
    };
  }

  function debugState() {
    const target = active ? detector.getTarget() : null;
    return {
      ready,
      active,
      blocked,
      siteKey,
      isTop,
      tab: { ...tab },
      settings: store.getSettings(),
      site: store.getSite(),
      remembered: store.getRememberedSpeed(),
      overlay: overlay ? overlay.inspect() : null,
      theater: active ? display.isActive() : false,
      expandedFrame: active ? display.hasExpandedFrame() : false,
      hasTarget: !!target,
      targetId: target ? target.id : null,
      media: active ? detector.getAll().map((media) => ({
        id: media.id,
        tag: media.tagName,
        rate: media.playbackRate,
        ...detector.describe(media),
        boost: audio.getBoost(media),
        abLoop: loop.get(media)
      })) : []
    };
  }

  function onMessage(message, _sender, sendResponse) {
    if (destroyed || !message || typeof message.type !== 'string') {
      return undefined;
    }

    switch (message.type) {
      case 'VP_TAB_SYNC':
        applySync(message);
        return undefined;
      case 'VP_COMMAND': {
        const handled = ready && run(message.action, message.args || {}, {
          explicit: !!message.explicit,
          source: message.source || 'remote'
        });
        sendResponse({ handled: !!handled, state: ready ? describe() : null });
        return undefined;
      }
      case 'VP_DESCRIBE':
        sendResponse(ready ? describe() : null);
        return undefined;
      case 'VP_PING':
        sendResponse({ alive: true });
        return undefined;
      case 'VP_REPORT':
        lastReport = '';
        report();
        return undefined;
      case 'VP_DEBUG':
        sendResponse(ready ? debugState() : { ready: false });
        return undefined;
      default:
        return undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Theater mode across frames
  //
  // A video inside an <iframe> can only fill its own frame. To fill the
  // window, each parent document has to stretch the iframe it sits in. The
  // child cannot name that iframe (frames only know their own window), so it
  // posts a one-time token to its parent; the parent recognises the sender by
  // window identity and has the service worker confirm the token really came
  // from this extension before touching the page.
  // ---------------------------------------------------------------------------

  function requestFrameMode(expand) {
    if (isTop || destroyed) {
      return;
    }
    send({ type: 'VP_FRAME_TOKEN', expand }).then((result) => {
      if (result && typeof result.token === 'string') {
        try {
          window.parent.postMessage({ velocityPlayerFrame: result.token }, '*');
        } catch (_error) {}
      }
    });
  }

  function onWindowMessage(event) {
    const token = event.data && event.data.velocityPlayerFrame;
    if (typeof token !== 'string' || !FRAME_TOKEN_PATTERN.test(token)) {
      return;
    }
    // Ours: the page has no use for it.
    event.stopImmediatePropagation();

    const source = event.source;
    if (destroyed || !active || !source || source === window) {
      return;
    }

    send({ type: 'VP_FRAME_TOKEN_CHECK', token }).then((result) => {
      if (!result || !result.valid || destroyed || !active) {
        return;
      }
      if (result.expand) {
        const frame = dom.findFrameElement(source);
        if (frame && display.expandFrame(frame)) {
          frameExpandedAt = Date.now();
        }
      } else {
        display.collapseFrame();
      }
      // Our own parent has to do the same for the frame we live in.
      if (!isTop) {
        try {
          window.parent.postMessage({ velocityPlayerFrame: token }, '*');
        } catch (_error) {}
      }
    });
  }
})();
