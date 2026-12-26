/*
 * Volume boost beyond 100%, using a Web Audio gain node.
 *
 * Routing an element through Web Audio cannot be undone for the life of the
 * page, and it goes silent if the media is cross-origin without CORS or is
 * DRM protected. So the element is only touched when the user actually asks
 * for a boost, and only after checking the cases that are known to break.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  const MIN_BOOST = 1;
  const MAX_BOOST = 4;
  const RESUME_TIMEOUT_MS = 400;
  const SILENCE_CHECK_DELAY_MS = 1500;

  const REASONS = {
    protected: 'Volume boost is not available for protected video',
    crossOrigin: 'Volume boost is not available for this media',
    busy: 'This site already processes its own audio',
    gesture: 'Click the page once, then try the volume boost again',
    unsupported: 'Volume boost is not supported here',
    silent: 'This site blocks audio processing. Reload the page to restore sound.'
  };

  function createAudioEngine({ onProblem } = {}) {
    const nodes = new WeakMap();
    let context = null;
    let disposed = false;

    function getBoost(media) {
      return nodes.get(media)?.boost ?? 1;
    }

    // Would routing this element through Web Audio produce silence?
    function blockedReason(media) {
      if (media.mediaKeys) {
        return 'protected';
      }
      const source = media.currentSrc;
      if (!source || /^(blob|data|mediastream):/i.test(source)) {
        return null;
      }
      try {
        if (new URL(source, document.baseURI).origin === window.location.origin) {
          return null;
        }
      } catch (_error) {
        return 'crossOrigin';
      }
      // Cross-origin is only usable when it was fetched with CORS.
      return media.crossOrigin === null ? 'crossOrigin' : null;
    }

    async function ensureRunningContext() {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) {
        return null;
      }
      if (!context || context.state === 'closed') {
        context = new AudioContextClass();
      }
      if (context.state !== 'running') {
        // resume() never settles without a user gesture, so do not wait on it
        // indefinitely.
        await Promise.race([
          context.resume().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, RESUME_TIMEOUT_MS))
        ]);
      }
      return context.state === 'running' ? context : null;
    }

    async function setBoost(media, value) {
      const boost = core.round(core.clamp(Number(value) || 1, MIN_BOOST, MAX_BOOST), 2);
      let node = nodes.get(media);

      if (!node) {
        if (boost === 1) {
          return { ok: true, boost: 1 };
        }

        const reason = blockedReason(media);
        if (reason) {
          return { ok: false, boost: 1, message: REASONS[reason] };
        }

        const audioContext = await ensureRunningContext();
        if (disposed) {
          return { ok: false, boost: 1, message: REASONS.unsupported };
        }
        if (!audioContext) {
          return { ok: false, boost: 1, message: window.AudioContext ? REASONS.gesture : REASONS.unsupported };
        }

        // Another setBoost for the same element may have finished meanwhile.
        node = nodes.get(media);
        if (!node) {
          try {
            const source = audioContext.createMediaElementSource(media);
            const gain = audioContext.createGain();
            const analyser = audioContext.createAnalyser();
            analyser.fftSize = 256;
            source.connect(gain);
            gain.connect(audioContext.destination);
            source.connect(analyser);
            node = { source, gain, analyser, boost: 1, checked: false };
            nodes.set(media, node);
          } catch (_error) {
            // Thrown when the page has already wired this element into its own
            // audio graph.
            return { ok: false, boost: 1, message: REASONS.busy };
          }
        }
      }

      node.boost = boost;
      node.gain.gain.value = boost;
      if (!node.checked) {
        scheduleSilenceCheck(media, node);
      }
      return { ok: true, boost };
    }

    function adjustBoost(media, delta) {
      return setBoost(media, getBoost(media) + delta);
    }

    // Safety net for the one case the up-front checks cannot see: a same-origin
    // URL that redirects to another origin. If the element is playing with
    // sound but nothing reaches the graph, say so instead of leaving the user
    // with a mysteriously silent video.
    function scheduleSilenceCheck(media, node) {
      node.checked = true;
      setTimeout(() => {
        if (disposed || media.paused || media.ended || media.muted || media.volume === 0 || media.readyState < 3) {
          node.checked = false;
          return;
        }
        const samples = new Uint8Array(node.analyser.fftSize);
        node.analyser.getByteTimeDomainData(samples);
        if (samples.every((sample) => sample === 128) && hasAudioTrack(media)) {
          onProblem?.(media, REASONS.silent);
        }
      }, SILENCE_CHECK_DELAY_MS);
    }

    function hasAudioTrack(media) {
      // Only Chromium exposes this; if it is missing assume there is audio.
      const decoded = media.webkitAudioDecodedByteCount;
      return typeof decoded !== 'number' || decoded > 0;
    }

    function destroy() {
      disposed = true;
      // The graph is left connected on purpose: closing the context would
      // silence every element that was routed through it.
    }

    return {
      getBoost,
      setBoost,
      adjustBoost,
      destroy,
      MIN_BOOST,
      MAX_BOOST
    };
  }

  root.audioEngine = { createAudioEngine };
})();
