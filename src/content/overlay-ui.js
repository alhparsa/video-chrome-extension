/*
 * On-video controls.
 *
 * One small bar per document (not one per video) that attaches to whichever
 * video the pointer is over, and shrinks to a speed badge on the video being
 * watched when its speed is not 1x. The bar can be dragged anywhere on the
 * video and hidden per site. A separate transient indicator ("HUD") confirms
 * keyboard actions.
 *
 * Everything lives in a closed shadow root on a single host element that sits
 * in the browser's top layer, so page styles cannot reach it, it needs no
 * z-index fight, and it stays visible in native fullscreen.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;
  const dom = root.dom;

  const MIN_VIDEO_WIDTH = 220;
  const MIN_VIDEO_HEIGHT = 120;
  const EDGE_PADDING = 10;
  const DRAG_THRESHOLD = 5;
  const LEAVE_GRACE_MS = 250;
  const OCCLUSION_CHECK_MS = 300;
  const HUD_MS = 1100;
  const HUD_LONG_MS = 4200;
  const HUD_MAX_MS = 10000;

  const HOST_STYLE = [
    'all: initial',
    'position: fixed',
    'top: 0',
    'left: 0',
    'right: auto',
    'bottom: auto',
    'width: 0',
    'height: 0',
    'margin: 0',
    'padding: 0',
    'border: 0',
    'overflow: visible',
    'background: transparent',
    'pointer-events: none',
    'z-index: 2147483647',
    'display: block',
    'opacity: 1',
    'visibility: visible',
    'transform: none',
    'filter: none'
  ].map((rule) => `${rule} !important`).join('; ');

  const CSS = `
    :host { all: initial; }

    .layer {
      position: absolute;
      left: 0;
      top: 0;
      width: 0;
      height: 0;
      font: 600 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #fff;
      -webkit-font-smoothing: antialiased;
      user-select: none;
      -webkit-user-select: none;
    }

    /* Flat on purpose: one near-black surface, a hairline border, one accent.
       It stays dark in light and dark themes because it sits on top of video. */
    .bar, .hud {
      position: absolute;
      left: 0;
      top: 0;
      box-sizing: border-box;
      background: #111;
      border: 1px solid rgba(255, 255, 255, 0.2);
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 120ms ease, visibility 0s linear 120ms;
    }

    .bar {
      display: flex;
      align-items: center;
      gap: 2px;
      height: 32px;
      padding: 0 3px;
      border-radius: 8px;
      touch-action: none;
    }

    .bar[data-shown="true"], .hud[data-shown="true"] {
      opacity: 1;
      visibility: visible;
      transition: opacity 120ms ease, visibility 0s;
    }
    .bar[data-shown="true"] { pointer-events: auto; }

    .bar[data-mode="badge"] {
      height: 24px;
      padding: 0;
      border-radius: 6px;
    }
    .bar[data-mode="badge"][data-shown="true"] { opacity: 0.9; }
    .bar[data-mode="badge"] > :not(.speed) { display: none; }
    .bar[data-mode="badge"] .speed { height: 22px; min-width: 48px; padding: 0 8px; border-radius: 5px; }

    .bar.dragging { cursor: grabbing; transition: none; }
    .bar.dragging * { cursor: grabbing !important; }

    .grip {
      width: 14px;
      height: 24px;
      cursor: grab;
      box-sizing: border-box;
      padding: 6px 3px;
      background-image: radial-gradient(circle, rgba(255, 255, 255, 0.55) 1px, transparent 1.4px);
      background-size: 4px 4px;
      background-clip: content-box;
    }
    .grip:hover { background-image: radial-gradient(circle, #fff 1px, transparent 1.4px); }

    button {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 24px;
      min-width: 24px;
      padding: 0 6px;
      border-radius: 5px;
      font: inherit;
      color: inherit;
      cursor: pointer;
    }
    button:hover { background: rgba(255, 255, 255, 0.14); }
    button:active { background: rgba(255, 255, 255, 0.24); }
    button[hidden] { display: none; }

    .step { font-size: 16px; font-weight: 500; }
    .speed {
      min-width: 54px;
      padding: 0 8px;
      font-variant-numeric: tabular-nums;
    }
    .speed[data-changed="true"],
    .theater[data-active="true"],
    .cast[data-active="true"] { background: #2360ff; }
    .speed[data-changed="true"]:hover,
    .theater[data-active="true"]:hover,
    .cast[data-active="true"]:hover { background: #3a72ff; }

    svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
    .close { color: rgba(255, 255, 255, 0.7); }
    .close:hover { color: #fff; }
    .label[hidden] { display: none; }
    .label {
      max-width: 150px;
      padding: 0 8px 0 4px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
      color: rgba(255, 255, 255, 0.85);
    }

    .hud {
      /* Sized to its text. Without this an absolutely placed box shrinks to
         whatever room its container happens to have, which can be none. */
      width: max-content;
      max-width: min(420px, calc(100vw - 16px));
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 500;
      line-height: 1.35;
      font-variant-numeric: tabular-nums;
      text-align: center;
      white-space: pre-line;
    }
  `;

  const ICON_THEATER = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/></svg>';
  const ICON_EXIT_THEATER = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4"/></svg>';
  const ICON_CAST = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 5.5V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9.5M2 8a5 5 0 0 1 5 5M2 10.5A2.5 2.5 0 0 1 4.5 13M2 13h.01"/></svg>';
  const ICON_PLAY = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5v9l7.5-4.5z" fill="currentColor"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5v9M10.5 3.5v9" stroke-width="2.4"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

  function createOverlayUI({ getSettings, getSite, isBlocked, isTheaterVideo, isCastOffered, getCast, getCastVideo, containerOf, actions }) {
    let disposed = false;
    let host = null;
    let layer = null;
    let bar = null;
    let hud = null;
    let elements = null;

    let hoverVideo = null; // video under the pointer
    let primaryVideo = null; // video shortcuts currently act on (badge goes here)
    let target = null; // video the bar is attached to right now
    let mode = 'hidden'; // 'hidden' | 'badge' | 'full'
    let pointerActive = false;
    let overBar = false;
    let occluded = false;
    let press = null;
    let dragPosition = null;
    let suppressClickUntil = 0;

    let idleTimer = 0;
    let leaveTimer = 0;
    let hudTimer = 0;
    let frame = 0;
    let lastOcclusionCheck = 0;

    // ---- DOM ---------------------------------------------------------------

    function ensureHost() {
      if (host) {
        attachHost();
        return true;
      }
      if (disposed || !document.documentElement) {
        return false;
      }

      host = document.createElement('velocity-player-ui');
      host.setAttribute('style', HOST_STYLE);
      host.setAttribute('aria-hidden', 'true');
      if (typeof host.showPopover === 'function') {
        host.setAttribute('popover', 'manual');
      }

      const shadow = host.attachShadow({ mode: 'closed' });
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(CSS);
        shadow.adoptedStyleSheets = [sheet];
      } catch (_error) {
        const style = document.createElement('style');
        style.textContent = CSS;
        shadow.appendChild(style);
      }

      layer = document.createElement('div');
      layer.className = 'layer';

      bar = document.createElement('div');
      bar.className = 'bar';
      bar.dataset.mode = 'hidden';
      bar.innerHTML = `
        <span class="grip" title="Drag to move. Double-click to reset the position."></span>
        <button type="button" class="device" tabindex="-1" hidden>${ICON_PAUSE}</button>
        <span class="label" hidden></span>
        <button type="button" class="step minus" tabindex="-1" title="Slower">−</button>
        <button type="button" class="speed" tabindex="-1" title="Reset to 1×">1.00×</button>
        <button type="button" class="step plus" tabindex="-1" title="Faster">+</button>
        <button type="button" class="theater" tabindex="-1" title="Theater mode">${ICON_THEATER}</button>
        <button type="button" class="cast" tabindex="-1" title="Cast to a device" hidden>${ICON_CAST}</button>
        <button type="button" class="close" tabindex="-1" title="Hide these controls on this site">${ICON_CLOSE}</button>
      `;

      hud = document.createElement('div');
      hud.className = 'hud';
      hud.setAttribute('role', 'status');

      layer.append(bar, hud);
      shadow.appendChild(layer);

      elements = {
        grip: bar.querySelector('.grip'),
        device: bar.querySelector('.device'),
        label: bar.querySelector('.label'),
        minus: bar.querySelector('.minus'),
        speed: bar.querySelector('.speed'),
        plus: bar.querySelector('.plus'),
        theater: bar.querySelector('.theater'),
        cast: bar.querySelector('.cast'),
        close: bar.querySelector('.close')
      };

      wireBar();
      attachHost();
      document.addEventListener('fullscreenchange', onFullscreenChange, true);
      return true;
    }

    // (Re)inserts the host and makes sure it is the top-most top-layer element.
    function attachHost({ repromote = false } = {}) {
      if (!host || !document.documentElement) {
        return;
      }
      if (!host.isConnected) {
        document.documentElement.appendChild(host);
        repromote = true;
      }
      if (typeof host.showPopover !== 'function') {
        // No popover support: at least follow the fullscreen element.
        const fullscreen = document.fullscreenElement;
        const parent = fullscreen && fullscreen.tagName !== 'VIDEO' && fullscreen.tagName !== 'IFRAME' ? fullscreen : document.documentElement;
        if (host.parentNode !== parent) {
          parent.appendChild(host);
        }
        return;
      }
      try {
        const open = host.matches(':popover-open');
        if (open && repromote) {
          host.hidePopover();
          host.showPopover();
        } else if (!open) {
          host.showPopover();
        }
      } catch (_error) {}
    }

    function onFullscreenChange() {
      // Whatever just entered fullscreen was pushed on top of us.
      attachHost({ repromote: true });
      schedule();
    }

    function wireBar() {
      // Nothing that happens on our controls should reach the page's own
      // handlers (a click on the bar must not toggle play on the player).
      for (const type of ['click', 'dblclick', 'auxclick', 'contextmenu', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend']) {
        layer.addEventListener(type, (event) => event.stopPropagation());
      }
      // Keep keyboard focus where it was, so the page's own hotkeys and ours
      // keep working after a click on the bar.
      layer.addEventListener('mousedown', (event) => event.preventDefault());

      layer.addEventListener('click', (event) => {
        if (performance.now() < suppressClickUntil) {
          event.stopImmediatePropagation();
          event.preventDefault();
        }
      }, true);

      bar.addEventListener('pointerenter', () => {
        overBar = true;
        update();
      });
      bar.addEventListener('pointerleave', () => {
        overBar = false;
        restartIdleTimer();
        update();
      });

      elements.minus.addEventListener('click', () => withTarget((video) => actions.adjustSpeed(video, -1)));
      elements.plus.addEventListener('click', () => withTarget((video) => actions.adjustSpeed(video, 1)));
      elements.speed.addEventListener('click', () => withTarget((video) => actions.resetSpeed(video)));
      elements.theater.addEventListener('click', () => withTarget((video) => actions.toggleTheater(video)));
      elements.cast.addEventListener('click', () => withTarget((video) => actions.toggleCast(video)));
      elements.device.addEventListener('click', () => withTarget((video) => actions.toggleCastPlay(video)));
      elements.close.addEventListener('click', () => actions.hideOnSite());
      elements.grip.addEventListener('dblclick', () => actions.savePosition(null));

      bar.addEventListener('pointerdown', onPressStart);
    }

    function withTarget(callback) {
      if (target && target.isConnected) {
        callback(target);
        pointerActive = true;
        restartIdleTimer();
        update();
      }
    }

    // ---- dragging ----------------------------------------------------------

    function onPressStart(event) {
      if (event.button !== 0 || !target || press) {
        return;
      }
      if (event.target.closest && event.target.closest('.close')) {
        return;
      }

      const rect = bar.getBoundingClientRect();
      press = {
        id: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
        dragging: false
      };
      window.addEventListener('pointermove', onPressMove, true);
      window.addEventListener('pointerup', onPressEnd, true);
      window.addEventListener('pointercancel', onPressEnd, true);
    }

    function onPressMove(event) {
      if (!press || event.pointerId !== press.id) {
        return;
      }

      if (!press.dragging) {
        if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) < DRAG_THRESHOLD) {
          return;
        }
        press.dragging = true;
        bar.classList.add('dragging');
        try {
          bar.setPointerCapture(press.id);
        } catch (_error) {}
      }

      event.preventDefault();
      event.stopPropagation();

      const area = visibleArea(target);
      if (!area) {
        return;
      }
      dragPosition = positionFromPoint(area, event.clientX - press.offsetX, event.clientY - press.offsetY);
      place();
    }

    function onPressEnd(event) {
      if (!press || event.pointerId !== press.id) {
        return;
      }
      window.removeEventListener('pointermove', onPressMove, true);
      window.removeEventListener('pointerup', onPressEnd, true);
      window.removeEventListener('pointercancel', onPressEnd, true);

      const wasDragging = press.dragging;
      try {
        bar.releasePointerCapture(press.id);
      } catch (_error) {}
      press = null;

      if (wasDragging) {
        bar.classList.remove('dragging');
        // The click that follows a drag must not press a button.
        suppressClickUntil = performance.now() + 80;
        event.stopPropagation();

        const position = dragPosition ? snapPosition(dragPosition) : null;
        dragPosition = null;
        if (position && event.type === 'pointerup') {
          actions.savePosition(position);
        }
        restartIdleTimer();
        update();
      }
    }

    function positionFromPoint(area, left, top) {
      const travelX = Math.max(1, area.width - bar.offsetWidth - EDGE_PADDING * 2);
      const travelY = Math.max(1, area.height - bar.offsetHeight - EDGE_PADDING * 2);
      return {
        x: core.clamp((left - area.left - EDGE_PADDING) / travelX, 0, 1),
        y: core.clamp((top - area.top - EDGE_PADDING) / travelY, 0, 1)
      };
    }

    function snapPosition(position) {
      const snap = (value) => {
        if (value < 0.04) {
          return 0;
        }
        if (value > 0.96) {
          return 1;
        }
        if (Math.abs(value - 0.5) < 0.04) {
          return 0.5;
        }
        return core.round(value, 3);
      };
      return { x: snap(position.x), y: snap(position.y) };
    }

    // ---- state -------------------------------------------------------------

    function barEnabled() {
      const settings = getSettings();
      if (isBlocked() || !settings.overlayEnabled || getSite().overlayHidden) {
        return false;
      }
      return settings.speedEnabled || settings.fullWindowEnabled;
    }

    function usable(video) {
      return !!video && video.isConnected && video.tagName === 'VIDEO';
    }

    // Decides what the bar should be doing and brings the DOM in line.
    function update() {
      if (disposed) {
        return;
      }

      let nextMode = 'hidden';
      let nextTarget = null;

      if (barEnabled()) {
        const settings = getSettings();
        if (press && press.dragging && usable(target)) {
          nextMode = 'full';
          nextTarget = target;
        } else if (usable(hoverVideo) && (pointerActive || overBar)) {
          nextMode = 'full';
          nextTarget = hoverVideo;
        } else if (usable(getCastVideo && getCastVideo())) {
          // While a video is being cast its controls stay up: the video here
          // is paused, and the bar is what says so and controls the device.
          nextMode = 'full';
          nextTarget = getCastVideo();
        } else if (
          settings.overlayBadge && settings.speedEnabled && usable(primaryVideo) &&
          !core.ratesEqual(primaryVideo.playbackRate, 1)
        ) {
          nextMode = 'badge';
          nextTarget = primaryVideo;
        }
      }

      if (nextMode === 'hidden') {
        mode = 'hidden';
        target = null;
        if (bar) {
          bar.dataset.shown = 'false';
        }
        stop();
        return;
      }

      if (!ensureHost()) {
        return;
      }

      if (nextTarget !== target) {
        occluded = false;
        lastOcclusionCheck = 0;
      }
      mode = nextMode;
      target = nextTarget;
      bar.dataset.mode = mode;
      renderControls();
      schedule();
    }

    function renderControls() {
      if (!bar || !target) {
        return;
      }
      const settings = getSettings();
      const cast = (getCast && getCast(target)) || { state: 'idle' };
      const casting = cast.state === 'connected' || cast.state === 'connecting';
      // While casting, the speed shown is the device's.
      const rate = cast.state === 'connected' ? cast.rate : target.playbackRate;
      const theater = !!isTheaterVideo(target);

      elements.speed.textContent = core.formatRate(rate);
      elements.speed.dataset.changed = core.ratesEqual(rate, 1) ? 'false' : 'true';
      elements.minus.hidden = !settings.speedEnabled;
      elements.plus.hidden = !settings.speedEnabled;
      elements.speed.hidden = !settings.speedEnabled;
      elements.theater.hidden = !settings.fullWindowEnabled;
      elements.theater.dataset.active = theater ? 'true' : 'false';
      elements.theater.title = theater ? 'Exit theater mode' : 'Theater mode';
      elements.cast.hidden = !(isCastOffered && isCastOffered(target));
      elements.cast.dataset.active = casting ? 'true' : 'false';
      elements.cast.title = casting ? 'Stop casting' : 'Cast to a device';

      // While casting: the device's name, and play / pause for the device.
      const device = cast.device || 'the device';
      elements.label.hidden = !casting;
      elements.label.textContent = cast.state === 'connected' ? device : 'Connecting…';
      elements.device.hidden = cast.state !== 'connected';
      if (cast.state === 'connected') {
        const wanted = cast.playing ? 'pause' : 'play';
        if (elements.device.dataset.icon !== wanted) {
          elements.device.dataset.icon = wanted;
          elements.device.innerHTML = cast.playing ? ICON_PAUSE : ICON_PLAY;
        }
        elements.device.title = cast.playing ? `Pause on ${device}` : `Play on ${device}`;
      }

      const icon = theater ? ICON_EXIT_THEATER : ICON_THEATER;
      if (elements.theater.dataset.icon !== (theater ? 'exit' : 'enter')) {
        elements.theater.dataset.icon = theater ? 'exit' : 'enter';
        elements.theater.innerHTML = icon;
      }
    }

    function currentPosition() {
      if (dragPosition) {
        return dragPosition;
      }
      return getSite().overlayPos || getSettings().overlayPos || { x: 0, y: 0 };
    }

    function visibleArea(video) {
      if (!usable(video)) {
        return null;
      }
      const area = dom.intersectRect(video.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      if (!area || area.width < MIN_VIDEO_WIDTH || area.height < MIN_VIDEO_HEIGHT) {
        return null;
      }
      return area;
    }

    function hostOffset() {
      // Normally (0, 0). If something made an ancestor the containing block
      // for fixed positioning, correct for it instead of drifting.
      const rect = host.getBoundingClientRect();
      return { x: rect.left, y: rect.top };
    }

    // Positions the bar. Returns false when it cannot be shown right now.
    function place() {
      const area = visibleArea(target);
      if (!area) {
        return false;
      }

      const position = currentPosition();
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      const offset = hostOffset();
      const x = area.left + EDGE_PADDING + position.x * Math.max(0, area.width - width - EDGE_PADDING * 2);
      const y = area.top + EDGE_PADDING + position.y * Math.max(0, area.height - height - EDGE_PADDING * 2);

      bar.style.transform = `translate(${Math.round(x - offset.x)}px, ${Math.round(y - offset.y)}px)`;
      bar.dataset.x = String(Math.round(x));
      bar.dataset.y = String(Math.round(y));

      if (mode === 'badge') {
        const now = performance.now();
        if (now - lastOcclusionCheck > OCCLUSION_CHECK_MS) {
          lastOcclusionCheck = now;
          occluded = isOccluded(x + width / 2, y + height / 2);
        }
        return !occluded;
      }
      occluded = false;
      return true;
    }

    // Is something that does not belong to the player drawn over this spot
    // (a sticky header the video scrolled under, a dialog)?
    function isOccluded(x, y) {
      let stack = [];
      try {
        stack = document.elementsFromPoint(x, y);
      } catch (_error) {
        return false;
      }
      const top = stack.find((element) => element !== host);
      if (!top || !target) {
        return false;
      }
      if (top === target || dom.composedContains(top, target)) {
        return false;
      }
      const container = containerOf(target);
      return !(container && dom.composedContains(container, top));
    }

    function schedule() {
      if (!frame && !disposed) {
        frame = requestAnimationFrame(tick);
      }
    }

    function stop() {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    }

    function tick() {
      frame = 0;
      if (disposed || mode === 'hidden' || !bar) {
        return;
      }
      if (!usable(target)) {
        update();
        return;
      }

      attachHost();
      const visible = place();
      bar.dataset.shown = visible ? 'true' : 'false';
      schedule();
    }

    function restartIdleTimer() {
      window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(() => {
        pointerActive = false;
        update();
      }, getSettings().overlayTimeout);
    }

    // ---- inputs from the rest of the extension -------------------------------

    function setHover(video) {
      window.clearTimeout(leaveTimer);
      if (video) {
        hoverVideo = video;
        pointerActive = true;
        restartIdleTimer();
        update();
        return;
      }
      // A short grace period avoids flicker when the pointer crosses a gap
      // (for example from the video onto the bar).
      leaveTimer = window.setTimeout(() => {
        if (overBar || (press && press.dragging)) {
          return;
        }
        hoverVideo = null;
        pointerActive = false;
        update();
      }, LEAVE_GRACE_MS);
    }

    function pointerActivity(video) {
      if (!video) {
        return;
      }
      window.clearTimeout(leaveTimer);
      const wasActive = pointerActive && hoverVideo === video;
      hoverVideo = video;
      pointerActive = true;
      restartIdleTimer();
      if (!wasActive) {
        update();
      }
    }

    function setPrimary(video) {
      if (primaryVideo !== video) {
        primaryVideo = video;
        update();
      }
    }

    // Called when something the bar depends on changed (speed, settings,
    // theater mode). Positions it right away rather than on the next frame,
    // so it is never drawn (or clickable) at a stale spot after the layout
    // jumps.
    function refresh() {
      update();
      placeNow();
    }

    function placeNow() {
      if (disposed || mode === 'hidden' || !bar || !usable(target)) {
        return;
      }
      bar.dataset.shown = place() ? 'true' : 'false';
    }

    // Something else (theater mode) just entered the top layer; go back on top.
    function raise() {
      if (host) {
        attachHost({ repromote: true });
        placeNow();
        schedule();
      }
    }

    function forget(video) {
      if (hoverVideo === video) {
        hoverVideo = null;
      }
      if (primaryVideo === video) {
        primaryVideo = null;
      }
      if (target === video) {
        update();
      }
    }

    // Brief confirmation of an action. `important` messages are shown even
    // when indicators are turned off, and stay a little longer.
    function showHud(text, { video = null, important = false } = {}) {
      if (disposed || (!important && !getSettings().hudEnabled)) {
        return;
      }
      if (!ensureHost()) {
        return;
      }

      hud.textContent = text;

      const offset = hostOffset();
      const area = usable(video) ? dom.intersectRect(video.getBoundingClientRect(), window.innerWidth, window.innerHeight) : null;
      const centerX = area ? area.left + area.width / 2 : window.innerWidth / 2;
      const top = area ? area.top + Math.min(56, Math.max(14, area.height * 0.12)) : 24;
      const width = hud.offsetWidth;
      const x = core.clamp(centerX - width / 2, 8, Math.max(8, window.innerWidth - width - 8));

      hud.style.transform = `translate(${Math.round(x - offset.x)}px, ${Math.round(top - offset.y)}px)`;
      hud.dataset.shown = 'true';

      window.clearTimeout(hudTimer);
      hudTimer = window.setTimeout(() => {
        if (hud) {
          hud.dataset.shown = 'false';
        }
        // Long messages (the ones that explain a failure) get time to be read.
      }, important ? core.clamp(text.length * 60, HUD_LONG_MS, HUD_MAX_MS) : HUD_MS);
    }

    function isOwnEvent(event) {
      if (!host) {
        return false;
      }
      try {
        return event.composedPath().includes(host);
      } catch (_error) {
        return false;
      }
    }

    function destroy() {
      if (disposed) {
        return;
      }
      disposed = true;
      stop();
      window.clearTimeout(idleTimer);
      window.clearTimeout(leaveTimer);
      window.clearTimeout(hudTimer);
      window.removeEventListener('pointermove', onPressMove, true);
      window.removeEventListener('pointerup', onPressEnd, true);
      window.removeEventListener('pointercancel', onPressEnd, true);
      document.removeEventListener('fullscreenchange', onFullscreenChange, true);
      if (host) {
        host.remove();
        host = null;
      }
    }

    return {
      setHover,
      pointerActivity,
      setPrimary,
      refresh,
      raise,
      forget,
      showHud,
      isOwnEvent,
      destroy,
      // Read-only view for tests and debugging.
      inspect: () => ({
        mode,
        shown: !!bar && bar.dataset.shown === 'true',
        occluded,
        x: bar ? Number(bar.dataset.x) : null,
        y: bar ? Number(bar.dataset.y) : null,
        width: bar ? bar.offsetWidth : 0,
        height: bar ? bar.offsetHeight : 0,
        speedText: elements ? elements.speed.textContent : '',
        labelText: elements && !elements.label.hidden ? elements.label.textContent : '',
        theaterActive: elements ? elements.theater.dataset.active === 'true' : false,
        hudText: hud && hud.dataset.shown === 'true' ? hud.textContent : '',
        hudRect: hud && hud.dataset.shown === 'true'
          ? (({ left, top, width, height }) => ({ x: left, y: top, width, height }))(hud.getBoundingClientRect())
          : null,
        hostConnected: !!host && host.isConnected,
        rects: elements ? Object.fromEntries(Object.entries(elements).map(([name, element]) => {
          const rect = element.getBoundingClientRect();
          return [name, { x: rect.left, y: rect.top, width: rect.width, height: rect.height }];
        })) : null
      })
    };
  }

  root.overlayUI = { createOverlayUI };
})();
