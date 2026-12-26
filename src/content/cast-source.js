/*
 * Finds a URL for a video that a cast device could fetch by itself.
 *
 * A device on the network cannot be handed the <video> element; it needs an
 * address it can load. There are two places to find one:
 *
 *   - The video plays a plain URL (a file, or an HLS playlist the browser
 *     plays natively): that URL is it.
 *   - The video is fed through Media Source Extensions, so its src is a blob:
 *     URL that only exists in this tab. The player still had to download a
 *     manifest (.m3u8 or .mpd) to know what to feed it, and the browser's
 *     resource timings name every URL the frame requested. Those manifests
 *     are the candidates; the service worker then works out which one is this
 *     video (see VP_CAST_PROBE).
 *
 * Players that fetch raw segments with no manifest (YouTube, for one) offer
 * nothing a device could load, and get no candidates.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  const MAX_MANIFESTS = 24;
  const MAX_CANDIDATES = 8;

  function createStreamFinder() {
    // path (URL without query) -> { url, kind }. Insertion order is first-seen
    // order. Keyed without the query string so a playlist that is re-fetched
    // with a fresh token each time stays one entry, holding its newest URL.
    const manifests = new Map();
    let observer = null;

    function note(url) {
      const kind = core.streamKindFromUrl(url);
      if (kind !== 'hls' && kind !== 'dash') {
        return;
      }
      const key = url.split(/[?#]/)[0];
      const known = manifests.get(key);
      if (known) {
        known.url = url;
        return;
      }
      manifests.set(key, { url, kind });
      if (manifests.size > MAX_MANIFESTS) {
        manifests.delete(manifests.keys().next().value);
      }
    }

    function start() {
      if (observer || typeof PerformanceObserver !== 'function') {
        return;
      }
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            note(entry.name);
          }
        });
        // buffered: also hands over what was requested before this ran.
        observer.observe({ type: 'resource', buffered: true });
      } catch (_error) {
        observer = null;
      }
    }

    function declaredType(video, src) {
      for (const source of video.querySelectorAll('source[src][type]')) {
        if (source.src === src) {
          return source.type;
        }
      }
      return '';
    }

    // URLs worth checking for this video, best guess first.
    function candidates(video) {
      if (!video || (video.tagName !== 'VIDEO' && video.tagName !== 'AUDIO')) {
        return [];
      }
      const src = video.currentSrc || video.src || '';
      if (/^https?:/i.test(src)) {
        return [{ url: src, kind: core.streamKindFromUrl(src) || 'file', contentType: declaredType(video, src) }];
      }

      const viaMediaSource = /^blob:/i.test(src)
        || (!src && video.srcObject && !(typeof MediaStream === 'function' && video.srcObject instanceof MediaStream));
      if (!viaMediaSource) {
        return [];
      }

      const all = [...manifests.values()];
      // The master playlist is usually the first thing a player asks for and
      // the per-quality playlists follow, so when there are too many to check
      // keep both ends.
      const chosen = all.length <= MAX_CANDIDATES
        ? all
        : [...all.slice(0, 2), ...all.slice(-(MAX_CANDIDATES - 2))];
      return chosen.map(({ url, kind }) => ({ url, kind, contentType: '' }));
    }

    function hasCandidate(video) {
      return candidates(video).length > 0;
    }

    function destroy() {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      manifests.clear();
    }

    return { start, note, candidates, hasCandidate, destroy };
  }

  root.castSource = { createStreamFinder };
})();
