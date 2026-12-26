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
  const FRAME_TOKEN_PATTERN = /^[a-f0-9]{32}$/;
  const VIDEO_ONLY_ACTIONS = new Set(['toggleTheater', 'togglePip', 'toggleCast', 'stepFrame', 'screenshot']);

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
  let finder = null; // finds a stream a cast device can load
  let sender = null; // talks to the cast device through Chrome
  let castVideo = null; // the video the cast session was started for
  let castGated = null; // set when the stream sent to the device could not be checked from outside the page
  let castStartedAt = 0;
  let castStopAsked = false; // the user (or a failure already reported) ended the cast, as opposed to the device
  let castFinished = false; // the device played the video to its end
  let castMutedLocal = null; // the local video's own muted state, while it is muted for the cast
  let castProblem = ''; // why the last attempt to cast failed, for the popup
  let castPlayGuard = null;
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

  // For the popup's Cast button. Chrome opens its device picker only from a
  // user gesture, and a message from the popup does not carry one into the
  // page; a function the popup runs in this frame from its click does. That
  // function calls this. (Same isolated world, so pages cannot reach it.)
  const commandFromPopup = (action) => (
    !destroyed && ready && typeof action === 'string'
      ? !!run(action, {}, { explicit: true, source: 'popup' })
      : false
  );
  root.commandFromPopup = commandFromPopup;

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
    finder = root.castSource.createStreamFinder();
    finder.start();
    sender = root.castSender.createCastSender({ onChange: onCastEvent });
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
      isCastOffered: (video) => castOffered(video),
      getCast: (video) => castInfo(video),
      getCastVideo: () => (castVideo && sender && sender.isActive() ? castVideo : null),
      containerOf: (video) => detector.containerOf(video),
      actions: {
        adjustSpeed: (video, direction) => run('adjustSpeed', { delta: direction * store.getSettings().speedStep }, { media: video, source: 'overlay' }),
        resetSpeed: (video) => run('resetSpeed', {}, { media: video, source: 'overlay' }),
        toggleTheater: (video) => run('toggleTheater', {}, { media: video, source: 'overlay' }),
        toggleCast: (video) => run('toggleCast', {}, { media: video, source: 'overlay' }),
        toggleCastPlay: () => run('castPlayPause', {}, { source: 'overlay' }),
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
      onHover: (video) => {
        noteCastable(video);
        overlay.setHover(video);
      },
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
    // A running cast is left alone: the device plays by itself, and Chrome's
    // own media controls can still stop it.
    stopGuardingLocalPlay();
    finder?.destroy();
    finder = null;
    sender = null;
    castVideo = null;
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
    if (root.commandFromPopup === commandFromPopup) {
      delete root.commandFromPopup;
    }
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
    const video = target && target.tagName === 'VIDEO' ? target : null;
    noteCastable(video);
    overlay.setPrimary(video);
    overlay.refresh();
    scheduleReport();
  }

  // ---------------------------------------------------------------------------
  // Casting
  //
  // The device plays the stream by itself (see cast-sender.js); this tab is
  // the remote. While a cast is on, the local video stays paused and the seek,
  // speed and volume actions go to the device instead.
  // ---------------------------------------------------------------------------

  const CAST_REASONS = {
    drm: 'This video is copy-protected, so only the site\'s own app can cast it',
    gated: 'The device could not load this video. The site only serves the stream to its own pages.',
    none: 'This player can only be cast with the site\'s own Cast button'
  };

  // Chrome is only asked about cast devices once the user is dealing with a
  // video that could actually be cast.
  function noteCastable(video) {
    if (video && sender && finder && finder.hasCandidate(video)) {
      sender.watchDevices();
    }
  }

  // Whether to put a Cast button on the bar. Chrome only looks for devices
  // once the user has opened a cast dialog in this browser session, so for
  // someone who has cast before the button does not wait for that.
  function castOffered(video) {
    if (!sender || !finder || !video) {
      return false;
    }
    if (castVideo === video && sender.isActive()) {
      return true;
    }
    return finder.hasCandidate(video) && sender.isSupported() && (sender.hasDevices() || store.hasCast());
  }

  function castStateFor(video) {
    if (!sender || !video || castVideo !== video || !sender.isActive()) {
      return 'idle';
    }
    return sender.getStatus().phase === 'casting' ? 'connected' : 'connecting';
  }

  // The detail is a short technical trace, there so a failure can be reported
  // usefully. The popup keeps the message after it has faded from the video.
  function castInfo(video) {
    const state = castStateFor(video);
    if (state === 'idle') {
      return { state };
    }
    const status = sender.getStatus();
    return {
      state,
      device: status.deviceName,
      playing: status.playerState === 'PLAYING' || status.playerState === 'BUFFERING',
      rate: status.rate
    };
  }

  const castDeviceName = () => (sender && sender.getStatus().deviceName) || 'the device';

  // Ends the cast because the user asked, or after a failure that has already
  // been explained.
  function stopCast() {
    castStopAsked = true;
    sender.stop();
  }

  // Play / pause on the device. False when nothing is being cast from here,
  // so that the key or click goes on to the page.
  function toggleDevicePlay() {
    if (!sender || !castVideo || sender.getStatus().phase !== 'casting') {
      return false;
    }
    const state = sender.getStatus().playerState;
    if (state === 'PLAYING' || state === 'BUFFERING') {
      sender.pause();
      showHud(`Paused on ${castDeviceName()}`, castVideo);
    } else {
      sender.play();
      showHud(`Playing on ${castDeviceName()}`, castVideo);
    }
    overlay?.refresh();
    scheduleReport();
    return true;
  }

  function castFailed(video, message, detail) {
    castProblem = detail ? `${message} (${detail})` : message;
    showHud(castProblem, video, true);
    scheduleReport();
  }

  const summarize = (label, checks) => `${label}: ${[...new Set(checks)].join(', ') || 'no answer'}`;

  // Works out which address to give the device. First the service worker asks
  // for each candidate the way a device would, with no cookies and no page
  // behind the request. If that gets nowhere, this page asks the way its own
  // player does: that at least tells which candidate is the video, and the
  // device is then handed that one and is itself the judge of whether it can
  // load it. A check that fails here must not be the last word, because it is
  // only an imitation of the device's request.
  async function resolveStream(video, candidates) {
    const urls = candidates.map((candidate) => candidate.url);
    const live = video.duration === Infinity;

    const direct = await send({ type: 'VP_CAST_PROBE', urls, duration: live ? 'live' : video.duration });
    if (direct && direct.stream) {
      return { stream: direct.stream, note: '' };
    }
    const directNote = summarize('direct', (direct && direct.checks) || []);
    if (direct && direct.reason === 'drm') {
      return { stream: null, reason: 'drm', note: directNote };
    }

    const seen = await Promise.all(urls.map((url) => core.inspectStream(url)));
    const pick = core.pickStream(seen, live ? Infinity : video.duration);
    const note = `${directNote}; ${summarize('page', seen.map((stream) => (stream.ok ? (stream.drm ? 'protected' : 'ok') : stream.error)))}`;
    if (pick.reason === 'drm') {
      return { stream: null, reason: 'drm', note };
    }
    // If even the page could not read one, the first address found is usually
    // the main playlist.
    return { stream: pick.stream || { ...candidates[0], ok: true }, gated: true, note };
  }

  function toggleCast(video) {
    if (sender.isActive()) {
      stopCast();
      return;
    }
    const candidates = finder.candidates(video);
    if (candidates.length === 0) {
      castFailed(video, CAST_REASONS.none);
      return;
    }

    castVideo = video;
    castGated = null;
    castProblem = '';
    castStopAsked = false;
    // Right here, inside the key press or click: Chrome only opens its
    // device picker from a user gesture.
    const beginning = sender.begin();
    // Meanwhile, work out which stream to send.
    const resolving = resolveStream(video, candidates).catch(() => (
      { stream: { ...candidates[0], ok: true }, gated: true, note: 'check failed' }
    ));

    Promise.all([beginning, resolving]).then(([session, resolved]) => {
      if (destroyed || !sender) {
        return;
      }
      if (!session.ok) {
        castVideo = null;
        if (!session.dismissed) {
          castFailed(video, session.message, session.detail);
        }
        overlay?.refresh();
        scheduleReport();
        return;
      }

      let stream = resolved.stream;
      if (!stream) {
        castFailed(video, CAST_REASONS[resolved.reason] || CAST_REASONS.none, resolved.note);
        stopCast();
        return;
      }
      castGated = resolved.gated ? resolved.note : null;
      const declared = candidates.find((candidate) => candidate.url === stream.url);
      if (declared && declared.contentType && !stream.contentType) {
        stream = { ...stream, contentType: declared.contentType };
      }

      const info = core.castMediaInfo(stream, {
        title: (navigator.mediaSession && navigator.mediaSession.metadata && navigator.mediaSession.metadata.title) || document.title,
        poster: video.poster
      });
      sender.load(info, { currentTime: stream.live ? undefined : video.currentTime }).then((result) => {
        if (destroyed || !sender) {
          return;
        }
        if (!result.ok) {
          castFailed(
            video,
            castGated === null ? result.message : CAST_REASONS.gated,
            [result.detail, castGated].filter(Boolean).join('; ')
          );
          stopCast();
          return;
        }
        // The device plays from here on.
        castStartedAt = Date.now();
        video.pause();
        guardLocalPlay(video);
        store.markCast();
        showHud(`Casting to ${castDeviceName()}`, video);
        overlay?.refresh();
        scheduleReport();
      });
    });
  }

  // While casting, the video in this tab stays paused: the device has the
  // picture and the sound. A site's player does not know that and shows the
  // video as paused, so people press its play (or "resume") button. That press
  // must never interrupt the device. It starts the device if it was paused and
  // otherwise changes nothing. Pausing the device is done from the bar, the
  // popup or the Space key.
  function guardLocalPlay(video) {
    stopGuardingLocalPlay();
    castPlayGuard = new AbortController();
    let forced = [];
    video.addEventListener('play', () => {
      if (!sender || castVideo !== video || sender.getStatus().phase !== 'casting' || castMutedLocal !== null) {
        return;
      }
      const time = Date.now();
      forced = forced.filter((at) => time - at < 3000);
      if (forced.length >= 5) {
        // A player that restarts itself every time it is paused. Pausing it
        // again would only spin; let it run without sound instead.
        castMutedLocal = video.muted;
        video.muted = true;
        return;
      }
      forced.push(time);
      video.pause();

      if (navigator.userActivation && navigator.userActivation.isActive) {
        if (sender.getStatus().playerState === 'PAUSED') {
          sender.play();
        }
        showHud(`Playing on ${castDeviceName()}`, video);
      }
    }, { signal: castPlayGuard.signal });
  }

  function stopGuardingLocalPlay() {
    if (castPlayGuard) {
      castPlayGuard.abort();
      castPlayGuard = null;
    }
  }

  function onCastEvent(type, detail) {
    if (!active || !sender) {
      return;
    }
    switch (type) {
      case 'phase':
        if (detail === 'launching') {
          showHud('Starting the player on the device…', castVideo);
        }
        break;
      case 'idle':
        // The device stopped playing by itself: FINISHED, ERROR, CANCELLED or
        // INTERRUPTED. Only the first two end the cast.
        if (detail === 'ERROR') {
          castFailed(
            castVideo,
            castGated === null ? root.castSender.MESSAGES.load : CAST_REASONS.gated,
            ['player error', castTrace(), castGated].filter(Boolean).join('; ')
          );
          stopCast();
        } else if (detail === 'FINISHED') {
          const video = castVideo;
          const status = sender.getStatus();
          const early = video && Number.isFinite(video.duration)
            && video.duration - status.currentTime > Math.max(10, video.duration * 0.05);
          if (early) {
            // The device says the video is over long before its end: it was
            // given something else (a clip, an advert) or lost the stream.
            castFailed(video, `${castDeviceName()} stopped early, as if the video were over`, `finished; ${castTrace()}`);
          } else {
            castFinished = true;
            showHud(`Finished on ${castDeviceName()}`, video);
          }
          stopCast();
        }
        return;
      case 'ended':
        castEnded(detail);
        break;
      default:
        break;
    }
    overlay?.refresh();
    scheduleReport();
  }

  // Where the cast stands, in a few words, for a failure message.
  function castTrace() {
    const status = sender.getStatus();
    const seconds = Math.round((Date.now() - castStartedAt) / 1000);
    return `${String(status.playerState || 'no state').toLowerCase()} at ${core.formatTime(status.currentTime)} after ${seconds}s`;
  }

  function castEnded({ reason, last }) {
    const video = castVideo;
    const asked = castStopAsked;
    const finished = castFinished;
    castVideo = null;
    castStopAsked = false;
    castFinished = false;
    stopGuardingLocalPlay();
    if (video && castMutedLocal !== null) {
      video.muted = castMutedLocal;
    }
    castMutedLocal = null;
    if (!video || last.phase !== 'casting') {
      return;
    }

    if (asked) {
      // Stopped from here. Carry on from where the device got to (unless a
      // failure was just reported, in which case its position means nothing).
      if (!castProblem && last.currentTime > 0 && Number.isFinite(video.duration)) {
        try {
          video.currentTime = Math.min(last.currentTime, video.duration);
        } catch (_error) {}
      }
      if (!castProblem && !finished) {
        showHud('Casting stopped', video);
      }
      return;
    }

    // Not from here: the device, Chrome's own controls or another app ended
    // it, or the connection dropped. Say so, with what is known.
    const seconds = Math.round((Date.now() - castStartedAt) / 1000);
    const trace = `${reason}; ${String(last.playerState || 'no state').toLowerCase()} at ${core.formatTime(last.currentTime)} after ${seconds}s`;
    if (reason === 'stopped') {
      if (last.currentTime > 0 && Number.isFinite(video.duration)) {
        try {
          video.currentTime = Math.min(last.currentTime, video.duration);
        } catch (_error) {}
      }
      castFailed(video, 'Casting was stopped from the device or from Chrome', trace);
    } else {
      castFailed(video, root.castSender.MESSAGES.lost, trace);
    }
  }

  // An action while casting, sent to the device instead of the local video.
  // Returns null for actions that still belong to the local video.
  function runOnDevice(name, args, media, settings) {
    const state = sender.getStatus();
    switch (name) {
      case 'seek': {
        const delta = Number(args.delta) || 0;
        const time = Math.max(0, state.currentTime + delta);
        sender.seekTo(time);
        showHud(`${delta < 0 ? '−' : '+'}${Math.abs(delta)}s  ·  ${core.formatTime(time)}`, media);
        return true;
      }
      case 'adjustSpeed':
      case 'setSpeed':
      case 'resetSpeed':
      case 'toggleSpeed': {
        if (!settings.speedEnabled) {
          return false;
        }
        let rate = 1;
        if (name === 'adjustSpeed') {
          rate = state.rate + (Number(args.delta) || 0);
        } else if (name === 'setSpeed') {
          rate = Number(args.value) || 1;
        } else if (name === 'toggleSpeed' && core.ratesEqual(state.rate, 1)) {
          rate = store.getRememberedSpeed() ?? settings.preferredSpeed;
        }
        // The cast player takes half to double speed.
        rate = core.clamp(core.round(rate, 2), 0.5, 2);
        sender.setRate(rate);
        // Shown a moment later, as the speed the device says it is playing
        // at: it may not take every speed, or any.
        setTimeout(() => {
          if (sender && sender.getStatus().phase === 'casting') {
            showHud(`${core.formatRate(sender.getStatus().rate)} on the device`, media);
            scheduleReport();
          }
        }, 600);
        return true;
      }
      case 'adjustVolume': {
        if (state.volume === null) {
          // Never guess: a wrong guess could be a jump to half volume.
          showHud('The device has not reported its volume', media);
          return true;
        }
        const level = core.clamp(core.round(state.volume + (args.direction < 0 ? -0.05 : 0.05), 2), 0, 1);
        sender.setDeviceVolume(level);
        showHud(`Device volume ${Math.round(level * 100)}%`, media);
        return true;
      }
      default:
        return null;
    }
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
    if (name === 'castPlayPause') {
      return toggleDevicePlay();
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

    if (castVideo === media && name !== 'toggleCast' && sender.getStatus().phase === 'casting') {
      const onDevice = runOnDevice(name, args, media, settings);
      if (onDevice !== null) {
        overlay.refresh();
        scheduleReport();
        return onDevice;
      }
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
      case 'toggleCast':
        if (!video) {
          return false;
        }
        toggleCast(video);
        break;
      case 'toggleLoop':
        showHud(describeLoop(loop.toggle(media)), media);
        break;
      case 'adjustVolume':
        audio.stepLevel(media, args.direction < 0 ? -1 : 1).then((result) => {
          showHud(result.ok ? `Volume ${Math.round(result.level * 100)}%` : result.message, media, !result.ok);
          scheduleReport();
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
      case 'toggleCast':
        return ['toggleCast', {}];
      case 'castPlayPause':
        return ['castPlayPause', {}];
      case 'toggleOverlay':
        return settings.overlayEnabled ? ['toggleOverlay', {}] : null;
      case 'boostVolumeUp':
        return ['adjustVolume', { direction: 1 }];
      case 'boostVolumeDown':
        return ['adjustVolume', { direction: -1 }];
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

    if (name === 'castPlayPause') {
      // Its key (Space by default) is the page's own play key. It is only
      // taken while this frame is casting, and never sent to another frame.
      return toggleDevicePlay();
    }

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
    const video = media && media.tagName === 'VIDEO' ? media : null;
    noteCastable(video);
    const castState = castStateFor(video);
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
      volume: media ? audio.getLevel(media) : 1,
      muted: media ? media.muted : false,
      theater: active ? display.isActive() : false,
      pip: !!media && document.pictureInPictureElement === media,
      // The popup lists Cast for any video with a stream a device could
      // load: asking is what makes Chrome look for devices.
      castAvailable: !!video && (castState !== 'idle' || (finder.hasCandidate(video) && sender.isSupported())),
      castState,
      castDevice: castState === 'idle' ? '' : sender.getStatus().deviceName,
      castPlaying: castState === 'connected' && castInfo(video).playing,
      castProblem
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
      cast: sender ? { status: sender.getStatus(), problem: castProblem, trace: sender.getTrace() } : null,
      media: active ? detector.getAll().map((media) => ({
        id: media.id,
        tag: media.tagName,
        rate: media.playbackRate,
        ...detector.describe(media),
        boost: audio.getBoost(media),
        level: audio.getLevel(media),
        abLoop: loop.get(media),
        cast: {
          state: castStateFor(media),
          candidates: finder.candidates(media).map((candidate) => candidate.kind),
          offered: castOffered(media),
          devices: sender.hasDevices()
        }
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
