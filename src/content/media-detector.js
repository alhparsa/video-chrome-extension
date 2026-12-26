/*
 * Finds and tracks <video>/<audio> elements in this document (including
 * shadow trees), and decides which one keyboard shortcuts should act on.
 *
 * Everything here is event driven. Nothing walks the DOM in response to a key
 * press; the full-document walk that looks for shadow roots only runs while
 * the page is visible and something has actually changed.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;
  const dom = root.dom;

  const MEDIA_EVENTS = [
    'loadstart', 'loadedmetadata', 'emptied', 'play', 'playing', 'pause', 'ended',
    'volumechange', 'ratechange', 'seeked', 'enterpictureinpicture', 'leavepictureinpicture'
  ];
  const SCAN_INTERVAL_MS = 2500;
  const CONTAINER_TTL_MS = 1500;
  const MIN_HOVER_WIDTH = 160;
  const MIN_HOVER_HEIGHT = 90;

  function createMediaDetector({ isOwnEvent, isTheaterVideo, onAdded, onRemoved, onChange, onHover, onPointerActivity }) {
    const known = new WeakMap(); // media -> info; survives the element leaving the DOM
    const tracked = new Set(); // media currently in the document
    const shadowRoots = new Map(); // ShadowRoot -> AbortController for its listeners
    const unscannedShadowRoots = []; // adopted, contents not looked at yet

    let disposed = false;
    let started = false;
    let dirty = true;
    let hovered = null;
    let lastPointer = null;
    let pointerFrame = 0;
    let pendingPointer = null;
    let scrollFrame = 0;
    let lastCatchUp = 0;
    let changeTimer = 0;
    let pruneTimer = 0;
    let scanTimer = 0;
    let mutationObserver = null;
    let intersectionObserver = null;

    // ---- lifecycle ---------------------------------------------------------

    function init() {
      if (started || disposed) {
        return;
      }
      started = true;

      intersectionObserver = new IntersectionObserver(onIntersections, {
        threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]
      });
      mutationObserver = new MutationObserver(onMutations);
      mutationObserver.observe(document, { childList: true, subtree: true });

      bindDocumentListeners();
      deepScan();

      scanTimer = window.setInterval(() => {
        // document.open() silently drops every listener on the document, so
        // re-adding them (a no-op when they are still there) keeps us alive.
        bindDocumentListeners();
        if (dirty && document.visibilityState === 'visible') {
          deepScan();
        }
      }, SCAN_INTERVAL_MS);
    }

    function bindDocumentListeners() {
      for (const type of MEDIA_EVENTS) {
        document.addEventListener(type, onMediaEvent, true);
      }
      document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
      document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
      document.addEventListener('pointerout', onPointerOut, { capture: true, passive: true });
      document.addEventListener('scroll', onScroll, { capture: true, passive: true });
      document.addEventListener('visibilitychange', onVisibilityChange, true);
      document.addEventListener('readystatechange', onReadyStateChange, true);
    }

    function destroy() {
      if (disposed) {
        return;
      }
      disposed = true;

      for (const type of MEDIA_EVENTS) {
        document.removeEventListener(type, onMediaEvent, true);
      }
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
      document.removeEventListener('pointermove', onPointerMove, { capture: true });
      document.removeEventListener('pointerout', onPointerOut, { capture: true });
      document.removeEventListener('scroll', onScroll, { capture: true });
      document.removeEventListener('visibilitychange', onVisibilityChange, true);
      document.removeEventListener('readystatechange', onReadyStateChange, true);

      for (const controller of shadowRoots.values()) {
        controller.abort();
      }
      shadowRoots.clear();

      mutationObserver?.disconnect();
      intersectionObserver?.disconnect();
      window.clearInterval(scanTimer);
      window.clearTimeout(changeTimer);
      window.clearTimeout(pruneTimer);
      cancelAnimationFrame(pointerFrame);
      cancelAnimationFrame(scrollFrame);

      for (const media of [...tracked]) {
        tracked.delete(media);
        try {
          onRemoved?.(media);
        } catch (_error) {}
      }
      hovered = null;
    }

    // ---- discovery ---------------------------------------------------------

    function onMutations(records) {
      dirty = true;
      let removed = false;

      for (const record of records) {
        if (record.removedNodes.length > 0) {
          removed = true;
        }
        // The element that received children may itself have just become a
        // shadow host.
        if (record.target.nodeType === 1) {
          adoptShadowRootOf(record.target);
        }
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) {
            scanElement(node);
          }
        }
      }
      scanNewShadowRoots();

      if (removed && tracked.size > 0) {
        // Players routinely detach and re-attach their <video>; pruning after
        // the current task means a moved element is never seen as removed.
        window.clearTimeout(pruneTimer);
        pruneTimer = window.setTimeout(prune, 0);
      }
    }

    // Looks at one added element and everything under it, so a web-component
    // player is picked up the moment it is inserted instead of at the next
    // periodic scan.
    function scanElement(element) {
      if (dom.isMediaElement(element)) {
        track(element);
        return;
      }
      adoptShadowRootOf(element);
      if (element.firstElementChild) {
        scanScope(element);
      }
    }

    function deepScan() {
      if (disposed) {
        return;
      }
      dirty = false;
      prune();

      for (const [shadow, controller] of shadowRoots) {
        if (!shadow.host || !shadow.host.isConnected) {
          controller.abort();
          shadowRoots.delete(shadow);
        }
      }

      scanScope(document);
      for (const shadow of [...shadowRoots.keys()]) {
        scanScope(shadow);
      }
      scanNewShadowRoots();
    }

    function scanScope(scope) {
      for (const media of scope.querySelectorAll('video, audio')) {
        track(media);
      }
      for (const element of scope.querySelectorAll('*')) {
        adoptShadowRootOf(element);
      }
    }

    function adoptShadowRootOf(element) {
      const shadow = dom.getShadowRoot(element);
      if (!shadow || shadowRoots.has(shadow)) {
        return;
      }
      const controller = new AbortController();
      shadowRoots.set(shadow, controller);
      unscannedShadowRoots.push(shadow);
      // Media events are not composed, so each shadow tree needs its own
      // listeners to hear about elements we have not seen yet.
      for (const type of MEDIA_EVENTS) {
        shadow.addEventListener(type, onMediaEvent, { capture: true, signal: controller.signal });
      }
      mutationObserver.observe(shadow, { childList: true, subtree: true });
    }

    // Shadow roots can nest; keep going until no new ones turn up.
    function scanNewShadowRoots() {
      while (unscannedShadowRoots.length > 0) {
        scanScope(unscannedShadowRoots.pop());
      }
    }

    // A full scan right now if anything changed since the last one. Used at
    // moments when being up to date matters more than the cost: the user just
    // clicked or pressed a shortcut.
    function catchUp() {
      if (disposed || !dirty) {
        return;
      }
      const now = Date.now();
      if (now - lastCatchUp < 400) {
        return;
      }
      lastCatchUp = now;
      deepScan();
    }

    function prune() {
      for (const media of [...tracked]) {
        if (!media.isConnected) {
          untrack(media);
        }
      }
    }

    function track(media) {
      if (disposed || tracked.has(media) || !dom.isMediaElement(media) || !media.isConnected) {
        return;
      }

      let info = known.get(media);
      if (!info) {
        info = {
          engaged: false,
          lastActiveAt: 0,
          visibleArea: 0,
          inViewport: false,
          container: null,
          containerAt: 0
        };
        known.set(media, info);
      }

      tracked.add(media);
      if (media.tagName === 'VIDEO') {
        measure(media, info);
        intersectionObserver.observe(media);
      }
      noteAudible(media, info);

      try {
        onAdded?.(media);
      } catch (error) {
        console.warn('Velocity Player: failed to attach to media', error);
      }
      queueChange();
    }

    function untrack(media) {
      if (!tracked.delete(media)) {
        return;
      }
      intersectionObserver?.unobserve(media);
      if (hovered === media) {
        setHovered(null);
      }
      try {
        onRemoved?.(media);
      } catch (_error) {}
      queueChange();
    }

    // ---- state -------------------------------------------------------------

    function onMediaEvent(event) {
      const media = event.target;
      if (disposed || !dom.isMediaElement(media)) {
        return;
      }
      if (!tracked.has(media)) {
        track(media);
        if (!tracked.has(media)) {
          return;
        }
      }

      const info = known.get(media);
      switch (event.type) {
        case 'play':
          info.lastActiveAt = Date.now();
          break;
        case 'playing':
        case 'volumechange':
          noteAudible(media, info);
          break;
        case 'enterpictureinpicture':
          markEngaged(media);
          break;
        default:
          break;
      }
      queueChange();
    }

    // Playing with sound is the clearest sign that this is what the user is
    // watching or listening to.
    function noteAudible(media, info) {
      if (!info.engaged && !media.paused && !media.ended && !media.muted && media.volume > 0) {
        info.engaged = true;
        info.lastActiveAt = info.lastActiveAt || Date.now();
      }
    }

    function markEngaged(media) {
      const info = known.get(media);
      if (!info) {
        return;
      }
      info.engaged = true;
      info.lastActiveAt = Date.now();
      queueChange();
    }

    function measure(media, info) {
      const rect = media.getBoundingClientRect();
      const visible = dom.intersectRect(rect, window.innerWidth, window.innerHeight);
      info.visibleArea = visible ? visible.width * visible.height : 0;
      info.inViewport = !!visible;
    }

    function onIntersections(entries) {
      let changed = false;
      for (const entry of entries) {
        const info = known.get(entry.target);
        if (!info) {
          continue;
        }
        const rect = entry.intersectionRect;
        const area = entry.isIntersecting ? rect.width * rect.height : 0;
        const inViewport = entry.isIntersecting && area > 0;
        if (inViewport !== info.inViewport || Math.abs(area - info.visibleArea) > 1) {
          info.visibleArea = area;
          info.inViewport = inViewport;
          changed = true;
        }
      }
      if (changed) {
        queueChange();
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'visible' && dirty) {
        deepScan();
      }
    }

    function onReadyStateChange() {
      // Catches everything the parser added while we were only half watching.
      dirty = true;
      deepScan();
    }

    function queueChange() {
      if (disposed || changeTimer) {
        return;
      }
      changeTimer = window.setTimeout(() => {
        changeTimer = 0;
        if (!disposed) {
          onChange?.();
        }
      }, 30);
    }

    // ---- pointer -----------------------------------------------------------

    function containerOf(media) {
      const info = known.get(media);
      if (!info || media.tagName !== 'VIDEO') {
        return media;
      }
      const now = Date.now();
      if (!info.container || !info.container.isConnected || now - info.containerAt > CONTAINER_TTL_MS) {
        info.container = dom.findPlayerContainer(media);
        info.containerAt = now;
      }
      return info.container;
    }

    // The tracked video under a point. `path` is the composed event path (or
    // the ancestor chain of the element at that point): a video only counts if
    // whatever is on top there belongs to its player, so a dialog or sticky
    // header covering the video does not light it up.
    function videoAtPoint(x, y, path) {
      let best = null;
      let bestArea = Infinity;

      for (const media of tracked) {
        if (media.tagName !== 'VIDEO') {
          continue;
        }
        const info = known.get(media);
        if (!info.inViewport) {
          continue;
        }
        const rect = media.getBoundingClientRect();
        if (rect.width < MIN_HOVER_WIDTH || rect.height < MIN_HOVER_HEIGHT) {
          continue;
        }
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
          continue;
        }
        if (!isPathRelated(path, media)) {
          continue;
        }
        const area = rect.width * rect.height;
        if (area < bestArea) {
          best = media;
          bestArea = area;
        }
      }
      return best;
    }

    function isPathRelated(path, media) {
      if (!path || path.length === 0) {
        return false;
      }
      if (path.includes(media)) {
        return true;
      }
      const container = containerOf(media);
      if (container && container !== media && path.includes(container)) {
        return true;
      }
      // The topmost element is an ancestor of the video (for example a video
      // with pointer-events: none): the video is what is visible there.
      const top = path[0];
      return !!top && top.nodeType === 1 && dom.composedContains(top, media);
    }

    function onPointerDown(event) {
      if (disposed || !event.isTrusted) {
        return;
      }
      lastPointer = { x: event.clientX, y: event.clientY };
      // A click is often what starts playback; make sure the player it is
      // aimed at is already known.
      catchUp();
      if (tracked.size === 0 || isOwnEvent?.(event)) {
        return;
      }

      const path = event.composedPath();
      const video = videoAtPoint(event.clientX, event.clientY, path);
      if (video) {
        markEngaged(video);
        return;
      }
      // Clicking the native controls of an <audio> element.
      const media = path.find((node) => dom.isMediaElement(node) && tracked.has(node));
      if (media) {
        markEngaged(media);
      }
    }

    function onPointerMove(event) {
      if (disposed || !event.isTrusted) {
        return;
      }
      lastPointer = { x: event.clientX, y: event.clientY };
      if (tracked.size === 0) {
        return;
      }

      // composedPath() is only valid during dispatch, so capture it now and do
      // the geometry once per frame.
      pendingPointer = {
        x: event.clientX,
        y: event.clientY,
        own: !!isOwnEvent?.(event),
        path: event.composedPath()
      };
      if (!pointerFrame) {
        pointerFrame = requestAnimationFrame(flushPointer);
      }
    }

    function flushPointer() {
      pointerFrame = 0;
      const pointer = pendingPointer;
      pendingPointer = null;
      if (disposed || !pointer) {
        return;
      }

      if (pointer.own) {
        // Over our own controls: keep whatever is hovered.
        if (hovered) {
          onPointerActivity?.(hovered, { overUI: true });
        }
        return;
      }

      const video = videoAtPoint(pointer.x, pointer.y, pointer.path);
      setHovered(video);
      if (video) {
        onPointerActivity?.(video, { overUI: false });
      }
    }

    function onPointerOut(event) {
      // No relatedTarget means the pointer left this document entirely (for
      // the browser chrome or into another frame).
      if (!event.relatedTarget && !isOwnEvent?.(event)) {
        lastPointer = null;
        pendingPointer = null;
        setHovered(null);
      }
    }

    function onScroll() {
      // The page can move under a stationary pointer.
      if (disposed || !lastPointer || tracked.size === 0 || scrollFrame) {
        return;
      }
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (disposed || !lastPointer) {
          return;
        }
        const top = document.elementFromPoint(lastPointer.x, lastPointer.y);
        if (top && isOwnEvent?.({ composedPath: () => dom.composedAncestors(top) })) {
          return;
        }
        setHovered(top ? videoAtPoint(lastPointer.x, lastPointer.y, dom.composedAncestors(top)) : null);
      });
    }

    function setHovered(video) {
      if (hovered === video) {
        return;
      }
      hovered = video;
      try {
        onHover?.(video);
      } catch (error) {
        console.warn('Velocity Player: hover handler failed', error);
      }
      queueChange();
    }

    // ---- selection ---------------------------------------------------------

    function describe(media) {
      const info = known.get(media) || {};
      return {
        kind: media.tagName === 'VIDEO' ? 'video' : 'audio',
        connected: media.isConnected,
        paused: media.paused,
        ended: media.ended,
        readyState: media.readyState,
        muted: media.muted,
        volume: media.volume,
        loop: media.loop,
        controls: media.controls,
        currentTime: media.currentTime,
        engaged: !!info.engaged,
        hovered: hovered === media,
        lastActiveAt: info.lastActiveAt || 0,
        visibleArea: info.visibleArea || 0,
        inViewport: !!info.inViewport,
        pip: document.pictureInPictureElement === media,
        theater: !!isTheaterVideo?.(media)
      };
    }

    function rankAll({ videoOnly = false } = {}) {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      const candidates = [];
      for (const media of tracked) {
        if (!media.isConnected || (videoOnly && media.tagName !== 'VIDEO')) {
          continue;
        }
        const descriptor = describe(media);
        candidates.push({
          media,
          eligible: core.isEligible(descriptor, viewport),
          rank: core.candidateRank(descriptor)
        });
      }
      return candidates;
    }

    // The media an action should apply to. By default only media that passes
    // the "the user is watching this" test; `explicit` lifts that for actions
    // the user aimed at this tab on purpose (popup, toolbar command).
    function getTarget({ explicit = false, videoOnly = false } = {}) {
      const best = core.pickCandidate(rankAll({ videoOnly }), { explicit });
      return best ? best.media : null;
    }

    // What this frame tells the service worker about its best media.
    function getSummary() {
      const candidates = rankAll();
      const best = core.pickCandidate(candidates, { explicit: true });
      if (!best) {
        return null;
      }
      return {
        eligible: best.eligible,
        rank: best.rank,
        rate: best.media.playbackRate,
        kind: best.media.tagName === 'VIDEO' ? 'video' : 'audio',
        count: candidates.length,
        videoCount: candidates.filter((candidate) => candidate.media.tagName === 'VIDEO').length
      };
    }

    return {
      init,
      destroy,
      rescan: deepScan,
      catchUp,
      getAll: () => [...tracked],
      getTarget,
      getSummary,
      getHovered: () => hovered,
      getLastActiveAt: (media) => known.get(media)?.lastActiveAt || 0,
      isTracked: (media) => tracked.has(media),
      containerOf,
      markEngaged,
      describe
    };
  }

  root.mediaDetector = { createMediaDetector };
})();
