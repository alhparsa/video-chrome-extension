/*
 * Theater mode (the player fills the browser window without going fullscreen)
 * and picture-in-picture.
 *
 * Theater mode sizes the player to the window with inline !important styles
 * and lifts it into the browser's top layer (the layer dialogs and fullscreen
 * use). The top layer is above everything else on the page no matter what
 * z-index, transform or overflow its ancestors have, so nothing from the page
 * can end up drawn over the video and no ancestor has to be modified.
 *
 * Every property that gets touched is recorded individually and put back on
 * exit, so the page ends up exactly as it was, including any other inline
 * styles the site changed in the meantime.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const dom = root.dom;

  const MAX_Z_INDEX = '2147483647';
  const HEALTH_CHECK_MS = 1000;

  // Properties that make an ancestor the containing block for position: fixed
  // descendants (or clip them), paired with the value that switches that off.
  const CONTAINMENT_RESETS = [
    ['transform', 'none'],
    ['translate', 'none'],
    ['rotate', 'none'],
    ['scale', 'none'],
    ['perspective', 'none'],
    ['filter', 'none'],
    ['backdrop-filter', 'none'],
    ['contain', 'none'],
    ['container-type', 'normal'],
    ['will-change', 'auto'],
    ['content-visibility', 'visible'],
    ['clip-path', 'none']
  ];

  const FILL_STYLES = [
    ['position', 'fixed'],
    ['top', '0px'],
    ['left', '0px'],
    ['right', 'auto'],
    ['bottom', 'auto'],
    ['width', '100vw'],
    ['height', '100vh'],
    ['min-width', '0px'],
    ['min-height', '0px'],
    ['max-width', 'none'],
    ['max-height', 'none'],
    ['margin-top', '0px'],
    ['margin-right', '0px'],
    ['margin-bottom', '0px'],
    ['margin-left', '0px'],
    ['padding-top', '0px'],
    ['padding-right', '0px'],
    ['padding-bottom', '0px'],
    ['padding-left', '0px'],
    ['border-top-width', '0px'],
    ['border-right-width', '0px'],
    ['border-bottom-width', '0px'],
    ['border-left-width', '0px'],
    ['box-sizing', 'border-box'],
    ['aspect-ratio', 'auto'],
    ['transform', 'none'],
    ['translate', 'none'],
    ['float', 'none'],
    ['z-index', MAX_Z_INDEX],
    ['background-color', 'rgb(0, 0, 0)']
  ];

  // Remembers the inline value of every property it overrides.
  function createStyleKeeper() {
    const saved = new Map(); // element -> Map(property -> [value, priority])
    const applied = new Map(); // element -> Map(property -> serialized value)

    function set(element, property, value) {
      let original = saved.get(element);
      if (!original) {
        original = new Map();
        saved.set(element, original);
        applied.set(element, new Map());
      }
      if (!original.has(property)) {
        original.set(property, [
          element.style.getPropertyValue(property),
          element.style.getPropertyPriority(property)
        ]);
      }
      element.style.setProperty(property, value, 'important');
      // Read back what the browser stored: it may serialize differently from
      // what was passed in, and reassert() compares against this.
      applied.get(element).set(property, element.style.getPropertyValue(property));
    }

    // Puts back anything the page changed. Returns whether it had to.
    function reassert(element) {
      const properties = applied.get(element);
      if (!properties) {
        return false;
      }
      let drifted = false;
      for (const [property, value] of properties) {
        if (
          element.style.getPropertyValue(property) !== value ||
          element.style.getPropertyPriority(property) !== 'important'
        ) {
          element.style.setProperty(property, value, 'important');
          drifted = true;
        }
      }
      return drifted;
    }

    function restore() {
      for (const [element, original] of saved) {
        for (const [property, [value, priority]] of original) {
          if (value) {
            element.style.setProperty(property, value, priority);
          } else {
            element.style.removeProperty(property);
          }
        }
        if (element.getAttribute('style') === '') {
          element.removeAttribute('style');
        }
      }
      saved.clear();
      applied.clear();
    }

    return { set, reassert, restore, elements: () => [...saved.keys()] };
  }

  // Shows `element` in the top layer by making it a manual popover. Returns a
  // function that undoes it, or null when that is not possible (the element
  // already is a popover, or the browser refuses).
  function promoteToTopLayer(keeper, element) {
    if (typeof element.showPopover !== 'function' || element.hasAttribute('popover')) {
      return null;
    }

    // The browser's default popover style sets a text colour, which would
    // override a colour the player only inherits. Pin what it has now.
    keeper.set(element, 'color', getComputedStyle(element).color);

    try {
      element.setAttribute('popover', 'manual');
      element.showPopover();
    } catch (_error) {
      element.removeAttribute('popover');
      return null;
    }

    return () => {
      try {
        if (element.matches(':popover-open')) {
          element.hidePopover();
        }
      } catch (_error) {}
      element.removeAttribute('popover');
    };
  }

  // Fallback for when the top layer cannot be used: make sure nothing above
  // `element` traps a fixed-position descendant, and put every ancestor on
  // top of its siblings. Deliberately heavy-handed; stacking contexts can be
  // created in too many ways to pick ancestors selectively.
  function releaseAncestors(keeper, element) {
    const stop = document.documentElement;
    for (let current = dom.composedParent(element); current && current !== stop; current = dom.composedParent(current)) {
      const computed = getComputedStyle(current);

      for (const [property, neutral] of CONTAINMENT_RESETS) {
        const value = computed.getPropertyValue(property);
        if (value && value !== neutral) {
          keeper.set(current, property, neutral);
        }
      }

      if (computed.position === 'static') {
        // z-index only applies to positioned boxes.
        keeper.set(current, 'position', 'relative');
      }
      keeper.set(current, 'z-index', MAX_Z_INDEX);
    }
  }

  // Makes `element` cover the window. Returns the undo for the top-layer
  // promotion (or null if the ancestor fallback was used instead).
  function fillWindow(keeper, element) {
    for (const [property, value] of FILL_STYLES) {
      keeper.set(element, property, value);
    }

    const demote = promoteToTopLayer(keeper, element);
    if (!demote) {
      releaseAncestors(keeper, element);
    }

    // If something still acts as the containing block (a filter on <html>,
    // say), "fixed" is measured from that box instead of the viewport.
    // Nudge the element back so it covers the window anyway.
    const rect = element.getBoundingClientRect();
    if (Math.abs(rect.top) > 1) {
      keeper.set(element, 'top', `${-rect.top}px`);
    }
    if (Math.abs(rect.left) > 1) {
      keeper.set(element, 'left', `${-rect.left}px`);
    }
    return demote;
  }

  // Pinning an element takes it out of the page flow, so everything after it
  // moves and the browser's scroll anchoring shifts the scroll position to
  // compensate. Remember where every scroller was so it can be put back.
  function captureScroll(element) {
    const positions = [];
    const record = (scroller) => {
      if (scroller && (scroller.scrollTop !== 0 || scroller.scrollLeft !== 0)) {
        positions.push({ scroller, top: scroller.scrollTop, left: scroller.scrollLeft });
      }
    };
    for (let current = dom.composedParent(element); current; current = dom.composedParent(current)) {
      if (current !== document.documentElement && current !== document.body) {
        record(current);
      }
    }
    return { x: window.scrollX, y: window.scrollY, positions };
  }

  function restoreScroll(saved) {
    const apply = () => {
      for (const { scroller, top, left } of saved.positions) {
        if (scroller.isConnected) {
          scroller.scrollTop = top;
          scroller.scrollLeft = left;
        }
      }
      // "instant" so a page with smooth scrolling does not animate back.
      window.scrollTo({ left: saved.x, top: saved.y, behavior: 'instant' });
    };
    apply();
    // Once more after layout has settled, in case anchoring moved it again.
    requestAnimationFrame(apply);
  }

  function lockScroll(keeper) {
    for (const element of [document.documentElement, document.body]) {
      if (element) {
        keeper.set(element, 'overflow-x', 'hidden');
        keeper.set(element, 'overflow-y', 'hidden');
      }
    }
  }

  function nudgeLayout() {
    // Players size their controls from resize events.
    requestAnimationFrame(() => {
      try {
        window.dispatchEvent(new Event('resize'));
      } catch (_error) {}
    });
  }

  function createVideoDisplayController({ onChange, onFrameModeChange }) {
    let session = null; // theater mode on a video in this document
    let frameSession = null; // a child <iframe> expanded on behalf of a video inside it

    function isActive() {
      return !!session;
    }

    function getVideo() {
      return session ? session.video : null;
    }

    function toggle(video) {
      return session ? deactivate() : activate(video);
    }

    function activate(video) {
      if (!video || video.tagName !== 'VIDEO' || !video.isConnected) {
        return false;
      }
      if (session) {
        deactivate({ silent: true });
      }

      const keeper = createStyleKeeper();
      const target = dom.findPlayerContainer(video) || video;
      const scroll = captureScroll(target);

      // Wrappers between the player box and the video have to stretch too.
      const wrappers = [];
      if (target !== video) {
        for (let current = dom.composedParent(video); current && current !== target; current = dom.composedParent(current)) {
          wrappers.push(current);
        }
      }

      const demote = fillWindow(keeper, target);
      keeper.set(target, 'overflow-x', 'hidden');
      keeper.set(target, 'overflow-y', 'hidden');

      for (const wrapper of wrappers) {
        keeper.set(wrapper, 'width', '100%');
        keeper.set(wrapper, 'height', '100%');
        keeper.set(wrapper, 'max-width', 'none');
        keeper.set(wrapper, 'max-height', 'none');
        keeper.set(wrapper, 'padding-top', '0px');
        keeper.set(wrapper, 'padding-bottom', '0px');
      }

      if (target !== video) {
        keeper.set(video, 'width', '100%');
        keeper.set(video, 'height', '100%');
        keeper.set(video, 'max-width', 'none');
        keeper.set(video, 'max-height', 'none');
        keeper.set(video, 'min-width', '0px');
        keeper.set(video, 'min-height', '0px');
        keeper.set(video, 'top', '0px');
        keeper.set(video, 'left', '0px');
        keeper.set(video, 'margin-top', '0px');
        keeper.set(video, 'margin-left', '0px');
      }
      // Letterbox instead of cropping: nobody wants subtitles cut off.
      keeper.set(video, 'object-fit', 'contain');

      lockScroll(keeper);

      const watched = [target, video, ...wrappers];
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          // Only writes when the page actually changed one of our properties,
          // so this cannot feed itself.
          keeper.reassert(record.target);
        }
      });
      for (const element of new Set(watched)) {
        observer.observe(element, { attributes: true, attributeFilter: ['style'] });
      }

      let hiddenChecks = 0;
      const timer = window.setInterval(() => {
        if (!session) {
          return;
        }
        if (!video.isConnected || !target.isConnected) {
          deactivate();
          return;
        }
        // The page navigated away from the player without removing it (single
        // page apps do this): do not leave the window locked on nothing.
        const rect = target.getBoundingClientRect();
        hiddenChecks = rect.width < 2 || rect.height < 2 ? hiddenChecks + 1 : 0;
        if (hiddenChecks >= 2) {
          deactivate();
        }
      }, HEALTH_CHECK_MS);

      // Native fullscreen and the top layer do not mix: a popover cannot go
      // fullscreen, and a fullscreen ancestor would be drawn over it. So real
      // fullscreen always replaces theater mode.
      const onFullscreenChange = () => {
        if (document.fullscreenElement) {
          deactivate();
        }
      };
      const onFullscreenError = (event) => {
        const element = event.target;
        if (!session || element !== target) {
          return;
        }
        // The player's own fullscreen button was refused because we made the
        // player a popover. Step aside and ask again while the click that
        // caused it still counts as a user gesture.
        deactivate();
        try {
          element.requestFullscreen().catch(() => {});
        } catch (_error) {}
      };
      document.addEventListener('fullscreenchange', onFullscreenChange, true);
      document.addEventListener('fullscreenerror', onFullscreenError, true);

      session = { video, target, keeper, observer, timer, demote, scroll, onFullscreenChange, onFullscreenError };
      nudgeLayout();
      onFrameModeChange?.(true);
      onChange?.({ active: true, video });
      return true;
    }

    function deactivate({ silent = false } = {}) {
      if (!session) {
        return false;
      }

      const { video, keeper, observer, timer, demote, scroll, onFullscreenChange, onFullscreenError } = session;
      session = null;

      observer.disconnect();
      window.clearInterval(timer);
      document.removeEventListener('fullscreenchange', onFullscreenChange, true);
      document.removeEventListener('fullscreenerror', onFullscreenError, true);
      demote?.();
      keeper.restore();
      restoreScroll(scroll);
      nudgeLayout();

      if (!silent) {
        onFrameModeChange?.(false);
        onChange?.({ active: false, video });
      }
      return true;
    }

    // ---- child frames ------------------------------------------------------
    // A video in theater mode inside an <iframe> only fills the iframe; the
    // parent document has to stretch the iframe itself over the window.

    function expandFrame(frame) {
      if (!frame || !frame.isConnected) {
        return false;
      }
      if (frameSession) {
        if (frameSession.frame === frame) {
          return true;
        }
        collapseFrame();
      }

      const keeper = createStyleKeeper();
      const scroll = captureScroll(frame);
      const demote = fillWindow(keeper, frame);
      lockScroll(keeper);

      // A new document in the frame means the video that asked for this is gone.
      const onLoad = () => collapseFrame();
      frame.addEventListener('load', onLoad);

      const timer = window.setInterval(() => {
        if (frameSession && !frame.isConnected) {
          collapseFrame();
        }
      }, HEALTH_CHECK_MS);

      frameSession = { frame, keeper, onLoad, timer, demote, scroll };
      nudgeLayout();
      return true;
    }

    function collapseFrame() {
      if (!frameSession) {
        return false;
      }
      const { frame, keeper, onLoad, timer, demote, scroll } = frameSession;
      frameSession = null;
      frame.removeEventListener('load', onLoad);
      window.clearInterval(timer);
      demote?.();
      keeper.restore();
      restoreScroll(scroll);
      nudgeLayout();
      return true;
    }

    // ---- picture in picture ------------------------------------------------

    async function togglePictureInPicture(video) {
      if (!video || video.tagName !== 'VIDEO') {
        return { ok: false, message: 'No video to pop out' };
      }
      if (!document.pictureInPictureEnabled) {
        return { ok: false, message: 'Picture in picture is not available on this page' };
      }

      try {
        if (document.pictureInPictureElement === video) {
          await document.exitPictureInPicture();
          return { ok: true, active: false };
        }
        if (video.disablePictureInPicture) {
          // The user asked for it explicitly; a site attribute should not veto that.
          video.disablePictureInPicture = false;
        }
        await video.requestPictureInPicture();
        return { ok: true, active: true };
      } catch (error) {
        if (error && error.name === 'NotAllowedError') {
          return { ok: false, message: 'Click the video once, then try picture in picture again' };
        }
        return { ok: false, message: 'Picture in picture is not available for this video yet' };
      }
    }

    function destroy() {
      deactivate();
      collapseFrame();
    }

    return {
      isActive,
      getVideo,
      toggle,
      activate,
      deactivate,
      expandFrame,
      collapseFrame,
      hasExpandedFrame: () => !!frameSession,
      togglePictureInPicture,
      destroy
    };
  }

  root.videoDisplay = { createVideoDisplayController, createStyleKeeper };
})();
