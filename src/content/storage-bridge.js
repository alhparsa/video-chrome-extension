/*
 * Storage access for a content-script instance.
 *
 * Layout in chrome.storage.local:
 *   global        - settings object (see core.normalizeSettings)
 *   site:<host>   - per-site overrides { speed?, overlayHidden?, overlayPos? }
 *   lastSpeed     - last speed set anywhere, used by the "everywhere" memory mode
 *   castUsed      - true once the user has cast a video with the extension
 *
 * A frame only reads its own site record, and only ever writes site:<host> and
 * lastSpeed, so tabs on different sites cannot clobber each other.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;

  function createStore({ siteKey, onInvalidated }) {
    const siteStorageKey = core.siteStorageKey(siteKey);
    const subscribers = new Set();

    let settings = core.normalizeSettings(null);
    let site = {};
    let lastSpeed = null;
    let castUsed = false;
    let disposed = false;

    const writeSite = core.debounce(() => {
      const value = core.normalizeSite(site);
      guard(() => (
        Object.keys(value).length === 0
          ? chrome.storage.local.remove(siteStorageKey)
          : chrome.storage.local.set({ [siteStorageKey]: value })
      ));
    }, 250);

    const writeLastSpeed = core.debounce(() => {
      guard(() => (
        lastSpeed === null
          ? chrome.storage.local.remove('lastSpeed')
          : chrome.storage.local.set({ lastSpeed })
      ));
    }, 250);

    const onChanged = (changes, areaName) => {
      if (areaName !== 'local' || disposed) {
        return;
      }

      const changed = { settings: false, site: false, lastSpeed: false };
      if (changes.global) {
        settings = core.normalizeSettings(changes.global.newValue);
        changed.settings = true;
      }
      if (changes[siteStorageKey]) {
        site = core.normalizeSite(changes[siteStorageKey].newValue);
        changed.site = true;
      }
      if (changes.lastSpeed) {
        lastSpeed = normalizeLastSpeed(changes.lastSpeed.newValue);
        changed.lastSpeed = true;
      }
      if (changes.castUsed) {
        castUsed = changes.castUsed.newValue === true;
      }
      if (changed.settings || changed.site || changed.lastSpeed) {
        notify(changed);
      }
    };

    function load() {
      return new Promise((resolve) => {
        const run = guard(() => chrome.storage.local.get(['global', siteStorageKey, 'lastSpeed', 'castUsed']));
        Promise.resolve(run).then((stored) => {
          if (stored) {
            settings = core.normalizeSettings(stored.global);
            site = core.normalizeSite(stored[siteStorageKey]);
            lastSpeed = normalizeLastSpeed(stored.lastSpeed);
            castUsed = stored.castUsed === true;
          }
          guard(() => chrome.storage.onChanged.addListener(onChanged));
          resolve();
        });
      });
    }

    // Runs an extension API call, swallowing the errors that only mean "this
    // content script outlived its extension" and telling the owner about it.
    function guard(call) {
      if (disposed) {
        return undefined;
      }
      try {
        const result = call();
        if (result && typeof result.then === 'function') {
          return result.catch((error) => {
            reportIfInvalidated(error);
            return undefined;
          });
        }
        return result;
      } catch (error) {
        reportIfInvalidated(error);
        return undefined;
      }
    }

    function reportIfInvalidated(error) {
      if (/context invalidated/i.test(String(error && error.message))) {
        onInvalidated?.();
      }
    }

    function notify(changed) {
      for (const subscriber of [...subscribers]) {
        try {
          subscriber(changed);
        } catch (error) {
          console.warn('Velocity Player: storage subscriber failed', error);
        }
      }
    }

    function updateSite(patch) {
      const next = { ...site };
      for (const [key, value] of Object.entries(patch || {})) {
        if (value === null || value === undefined || value === false) {
          delete next[key];
        } else {
          next[key] = value;
        }
      }
      site = core.normalizeSite(next);
      writeSite();
      notify({ settings: false, site: true, lastSpeed: false });
    }

    // The speed a newly loaded video should start at, or null for "leave it".
    function getRememberedSpeed() {
      if (settings.rememberSpeed === 'site') {
        return site.speed ?? null;
      }
      if (settings.rememberSpeed === 'global') {
        return lastSpeed;
      }
      return null;
    }

    // Going back to 1x forgets the speed instead of pinning 1x, so the site's
    // own speed setting works normally again.
    function rememberSpeed(rate) {
      const value = core.ratesEqual(rate, 1) ? null : core.clampRate(rate);
      if (settings.rememberSpeed === 'site') {
        if ((site.speed ?? null) !== value) {
          updateSite({ speed: value });
        }
      } else if (settings.rememberSpeed === 'global') {
        if (lastSpeed !== value) {
          lastSpeed = value;
          writeLastSpeed();
          notify({ settings: false, site: false, lastSpeed: true });
        }
      }
    }

    function destroy() {
      if (disposed) {
        return;
      }
      // Flush before flagging disposal so a pending write still goes out.
      writeSite.flush();
      writeLastSpeed.flush();
      disposed = true;
      subscribers.clear();
      try {
        chrome.storage.onChanged.removeListener(onChanged);
      } catch (_error) {}
    }

    return {
      siteKey,
      load,
      guard,
      getSettings: () => settings,
      getSite: () => site,
      getRememberedSpeed,
      rememberSpeed,
      // Whether the user has ever cast with this extension: from then on the
      // Cast button is shown without waiting for Chrome to find a device.
      hasCast: () => castUsed,
      markCast() {
        if (!castUsed) {
          castUsed = true;
          guard(() => chrome.storage.local.set({ castUsed: true }));
        }
      },
      updateSite,
      subscribe(listener) {
        subscribers.add(listener);
        return () => subscribers.delete(listener);
      },
      destroy
    };
  }

  function normalizeLastSpeed(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 && !core.ratesEqual(number, 1) ? core.clampRate(number) : null;
  }

  root.storageBridge = { createStore };
})();
