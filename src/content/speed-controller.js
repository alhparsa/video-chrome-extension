/*
 * Playback speed, seeking and frame stepping.
 *
 * The part that needs care is keeping a chosen speed across videos. Browsers
 * reset playbackRate to 1 whenever a media element loads a new source, and
 * most players also set their own rate while they start up. So for every new
 * source ("epoch") the remembered speed is applied, and then defended for a
 * short settling period against the player putting its own value back.
 * Outside those periods a rate change that did not come from us is respected:
 * it is the user picking a speed in the site's own menu.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  const SETTLE_AFTER_LOAD_MS = 2500;
  const SETTLE_AFTER_PLAY_MS = 1500;
  const SETTLE_AFTER_USER_MS = 800;
  // A page that insists on its own rate must win eventually, otherwise the two
  // sides would trade ratechange events forever.
  const MAX_REVERTS = 30;
  const MAX_USER_REVERTS = 6;
  const FRAME_SECONDS = 1 / 30;

  function createSpeedController({ getSettings, getRememberedSpeed, rememberSpeed, onRateChange }) {
    const states = new WeakMap();

    function attach(media) {
      if (states.has(media)) {
        return;
      }

      const state = {
        desired: null,
        enforceUntil: 0,
        reverts: 0,
        userEnforceUntil: 0,
        userReverts: 0,
        lastNonDefault: null,
        controller: new AbortController()
      };
      states.set(media, state);

      const options = { signal: state.controller.signal };
      media.addEventListener('loadstart', () => beginEpoch(media, state), options);
      media.addEventListener('loadedmetadata', () => {
        settle(state, SETTLE_AFTER_LOAD_MS, true);
        reassert(media, state);
      }, options);
      media.addEventListener('playing', () => {
        settle(state, SETTLE_AFTER_PLAY_MS, false);
        state.reverts = 0;
        reassert(media, state);
      }, options);
      media.addEventListener('ratechange', () => handleRateChange(media, state), options);

      beginEpoch(media, state);
    }

    function detach(media) {
      const state = states.get(media);
      if (state) {
        state.controller.abort();
        states.delete(media);
      }
    }

    // A new source is about to play in this element.
    function beginEpoch(media, state) {
      state.reverts = 0;
      state.userReverts = 0;
      state.userEnforceUntil = 0;

      const remembered = rateToAutoApply(media);
      state.desired = remembered;
      if (remembered === null) {
        state.enforceUntil = 0;
        return;
      }

      // Until metadata arrives nobody can tell how long the player will take
      // to finish initialising, so the window stays open.
      state.enforceUntil = media.readyState >= 1 ? Date.now() + SETTLE_AFTER_LOAD_MS : Infinity;
      apply(media, remembered);
    }

    function rateToAutoApply(media) {
      const settings = getSettings();
      if (!settings.speedEnabled || settings.rememberSpeed === 'off') {
        return null;
      }
      // Leave muted looping clips (GIF replacements, hero backgrounds) alone.
      if (media.loop && media.muted && !media.controls) {
        return null;
      }
      const remembered = getRememberedSpeed();
      return remembered === null || remembered === undefined ? null : core.clampRate(remembered);
    }

    function settle(state, duration, replaceOpenWindow) {
      if (state.desired === null) {
        return;
      }
      const until = Date.now() + duration;
      if (state.enforceUntil === Infinity) {
        if (replaceOpenWindow) {
          state.enforceUntil = until;
        }
        return;
      }
      state.enforceUntil = Math.max(state.enforceUntil, until);
    }

    function reassert(media, state) {
      if (state.desired !== null && !core.ratesEqual(media.playbackRate, state.desired)) {
        apply(media, state.desired);
      }
    }

    function handleRateChange(media, state) {
      const rate = media.playbackRate;

      if (state.desired !== null && !core.ratesEqual(rate, state.desired)) {
        const now = Date.now();
        if (now < state.userEnforceUntil && state.userReverts < MAX_USER_REVERTS) {
          state.userReverts += 1;
          apply(media, state.desired);
          return;
        }
        if (now < state.enforceUntil && state.reverts < MAX_REVERTS) {
          state.reverts += 1;
          apply(media, state.desired);
          return;
        }
        // Not ours, and not during start-up: accept it for this video.
        state.desired = rate;
      }

      if (!core.ratesEqual(rate, 1)) {
        state.lastNonDefault = rate;
      }
      onRateChange?.(media, rate);
    }

    function apply(media, rate) {
      try {
        if (!core.ratesEqual(media.playbackRate, rate)) {
          media.playbackRate = rate;
        }
      } catch (_error) {
        // Some streams reject rates they cannot play.
      }
      try {
        if ('preservesPitch' in media) {
          media.preservesPitch = !!getSettings().preservesPitch;
        }
      } catch (_error) {}
    }

    // A speed chosen through the extension. `remember: false` is for changes
    // that should not become the saved speed (toggling back to 1x).
    function setRate(media, value, { remember = true } = {}) {
      if (!media) {
        return 1;
      }
      attach(media);

      const state = states.get(media);
      const rate = core.clampRate(value);
      state.desired = rate;
      state.userEnforceUntil = Date.now() + SETTLE_AFTER_USER_MS;
      state.userReverts = 0;
      if (!core.ratesEqual(rate, 1)) {
        state.lastNonDefault = rate;
      }

      apply(media, rate);
      if (remember) {
        rememberSpeed?.(rate);
      }
      return rate;
    }

    function adjustRate(media, delta) {
      if (!media) {
        return 1;
      }
      const state = states.get(media);
      // Step from the speed we are aiming for, so quick repeated presses do
      // not depend on ratechange events having been delivered in between.
      const base = state && state.desired !== null && Date.now() < state.userEnforceUntil ? state.desired : media.playbackRate;
      return setRate(media, core.stepRate(base, delta));
    }

    function resetRate(media) {
      return setRate(media, 1);
    }

    // Switches between 1x and the speed the user normally watches at.
    function toggleRate(media) {
      if (!media) {
        return 1;
      }
      attach(media);
      const state = states.get(media);

      if (!core.ratesEqual(media.playbackRate, 1)) {
        return setRate(media, 1, { remember: false });
      }
      const preferred = state.lastNonDefault ?? getRememberedSpeed() ?? getSettings().preferredSpeed;
      return setRate(media, preferred);
    }

    function seek(media, deltaSeconds) {
      if (!media) {
        return null;
      }

      const target = media.currentTime + deltaSeconds;
      let next = Math.max(0, target);

      if (Number.isFinite(media.duration)) {
        next = core.clamp(target, 0, media.duration);
      } else if (media.seekable && media.seekable.length > 0) {
        // Live streams have no duration but do have a seekable window.
        const start = media.seekable.start(0);
        const end = media.seekable.end(media.seekable.length - 1);
        next = core.clamp(target, start, end);
      }

      try {
        media.currentTime = next;
      } catch (_error) {
        return null;
      }
      return next;
    }

    function stepFrame(media, direction) {
      if (!media || media.tagName !== 'VIDEO') {
        return null;
      }
      if (!media.paused) {
        media.pause();
      }
      const upper = Number.isFinite(media.duration) ? media.duration : Infinity;
      const next = core.clamp(media.currentTime + FRAME_SECONDS * direction, 0, upper);
      try {
        media.currentTime = next;
      } catch (_error) {
        return null;
      }
      return next;
    }

    // Settings changed: bring pitch handling in line on anything we control.
    function refresh(mediaList) {
      for (const media of mediaList) {
        const state = states.get(media);
        if (state && state.desired !== null) {
          apply(media, state.desired);
        }
      }
    }

    return {
      attach,
      detach,
      setRate,
      adjustRate,
      resetRate,
      toggleRate,
      seek,
      stepFrame,
      refresh
    };
  }

  root.speedController = { createSpeedController };
})();
