/*
 * A-B loop: press once to mark the start, again to mark the end, a third time
 * to clear it.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});

  const MIN_LOOP_SECONDS = 0.2;

  function createLoopController() {
    const states = new WeakMap();

    function ensure(media) {
      let state = states.get(media);
      if (state) {
        return state;
      }

      state = { start: null, end: null, controller: new AbortController() };
      states.set(media, state);

      const options = { signal: state.controller.signal };
      media.addEventListener('timeupdate', () => {
        if (state.start === null || state.end === null) {
          return;
        }
        if (media.currentTime >= state.end) {
          media.currentTime = state.start;
        }
      }, options);
      // With native looping off, reaching the end of the file stops playback
      // before timeupdate can wrap it.
      media.addEventListener('ended', () => {
        if (state.start !== null && state.end !== null) {
          media.currentTime = state.start;
          media.play().catch(() => {});
        }
      }, options);
      // Loop points mean nothing for the next video.
      media.addEventListener('loadstart', () => {
        state.start = null;
        state.end = null;
      }, options);

      return state;
    }

    // Returns the resulting stage so the caller can tell the user what happened.
    function toggle(media) {
      const state = ensure(media);

      if (state.start === null) {
        state.start = media.currentTime;
        return { stage: 'start', start: state.start };
      }

      if (state.end === null) {
        let start = state.start;
        let end = media.currentTime;
        if (end < start) {
          [start, end] = [end, start];
        }
        if (end - start < MIN_LOOP_SECONDS) {
          return { stage: 'too-short', start: state.start };
        }
        state.start = start;
        state.end = end;
        media.currentTime = start;
        return { stage: 'loop', start, end };
      }

      state.start = null;
      state.end = null;
      return { stage: 'off' };
    }

    function get(media) {
      const state = states.get(media);
      return state ? { start: state.start, end: state.end } : { start: null, end: null };
    }

    function detach(media) {
      const state = states.get(media);
      if (state) {
        state.controller.abort();
        states.delete(media);
      }
    }

    return { toggle, get, detach };
  }

  root.loopController = { createLoopController };
})();
