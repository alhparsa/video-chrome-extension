/*
 * Toolbar popup: shows and drives the main media of the active tab.
 *
 * The service worker says which frame holds the media (VP_POPUP_STATE); after
 * that the popup talks to that frame directly with VP_COMMAND.
 */
(() => {
  const core = globalThis.VelocityPlayer.core;
  const $ = (id) => document.getElementById(id);

  const POLL_MS = 1000;
  const isMac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');

  let tabId = null;
  let frameId = 0;
  let state = null;
  let settings = core.normalizeSettings(null);
  let site = {};
  let lastSpeed = null;
  let sliding = false;
  let pendingSpeed = null;
  let sendingSpeed = false;

  init().catch((error) => {
    console.warn('Velocity Player: popup failed to start', error);
    showMessage('Something went wrong. Close this and try again.');
  });

  async function init() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = typeof tab?.id === 'number' ? tab.id : null;
    const stored = await chrome.storage.local.get(['global', 'lastSpeed']);
    settings = core.normalizeSettings(stored.global);
    lastSpeed = Number(stored.lastSpeed) || null;
    wire();
    await refresh();
    // The speed can change behind the popup: page shortcuts, the next video.
    setInterval(refresh, POLL_MS);
  }

  function wire() {
    $('slower-btn').addEventListener('click', () => command('adjustSpeed', { delta: -settings.speedStep }));
    $('faster-btn').addEventListener('click', () => command('adjustSpeed', { delta: settings.speedStep }));
    $('fullwindow-btn').addEventListener('click', () => command('toggleTheater'));
    $('pip-btn').addEventListener('click', () => commandThenRefresh('togglePip'));
    $('cast-btn').addEventListener('click', castFromPopup);
    $('cast-play-btn').addEventListener('click', () => commandThenRefresh('castPlayPause'));
    $('screenshot-btn').addEventListener('click', () => command('screenshot'));
    $('boost-down-btn').addEventListener('click', () => commandThenRefresh('adjustVolume', { direction: -1 }));
    $('boost-up-btn').addEventListener('click', () => commandThenRefresh('adjustVolume', { direction: 1 }));
    $('forget-btn').addEventListener('click', forgetSpeed);
    $('settings-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

    const slider = $('speed-slider');
    slider.addEventListener('input', () => {
      sliding = true;
      $('rate-text').textContent = core.formatRate(slider.value);
      queueSpeed(Number(slider.value));
    });
    slider.addEventListener('change', () => { sliding = false; });

    $('overlay-toggle').addEventListener('change', (event) => setOverlayHidden(!event.target.checked));
    $('site-toggle').addEventListener('change', (event) => setBlocked(!event.target.checked));

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') {
        return;
      }
      if (changes.global) {
        settings = core.normalizeSettings(changes.global.newValue);
      }
      if (changes.lastSpeed) {
        lastSpeed = Number(changes.lastSpeed.newValue) || null;
      }
      if (state && changes[core.siteStorageKey(state.siteKey)]) {
        site = core.normalizeSite(changes[core.siteStorageKey(state.siteKey)].newValue);
      }
      render();
    });
  }

  async function refresh() {
    if (tabId === null) {
      state = null;
      render();
      return;
    }
    const reply = await chrome.runtime.sendMessage({ type: 'VP_POPUP_STATE', tabId }).catch(() => null);
    const next = reply?.reachable ? reply.state : null;
    if (next && next.siteKey !== state?.siteKey) {
      const key = core.siteStorageKey(next.siteKey);
      site = core.normalizeSite((await chrome.storage.local.get(key))[key]);
    }
    frameId = reply?.reachable ? reply.frameId : 0;
    state = next;
    render();
  }

  async function command(action, args = {}) {
    const reply = await chrome.tabs.sendMessage(
      tabId,
      { type: 'VP_COMMAND', action, args, explicit: true, source: 'popup' },
      { frameId }
    ).catch(() => null);
    if (reply?.state) {
      state = reply.state;
      render();
    } else {
      await refresh();
    }
  }

  // Chrome opens its cast device picker only from a user gesture. A message
  // does not carry this click into the page, but a function run in the frame
  // from this click does, so the command goes that way. Chrome's picker then
  // takes the focus and closes this popup, which is fine: the page owns the
  // cast from here.
  async function castFromPopup() {
    if (tabId === null) {
      return;
    }
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: () => globalThis.VelocityPlayer?.commandFromPopup?.('toggleCast')
    }).catch(() => null);
    setTimeout(refresh, 500);
  }

  // Picture in picture and volume changes finish after the reply is sent.
  async function commandThenRefresh(action, args) {
    await command(action, args);
    setTimeout(refresh, 500);
  }

  // Dragging fires faster than the page can answer; only the newest value matters.
  async function queueSpeed(value) {
    pendingSpeed = value;
    if (sendingSpeed) {
      return;
    }
    sendingSpeed = true;
    while (pendingSpeed !== null) {
      const next = pendingSpeed;
      pendingSpeed = null;
      await command('setSpeed', { value: next });
    }
    sendingSpeed = false;
  }

  function setOverlayHidden(hidden) {
    return updateSite((record) => { record.overlayHidden = hidden; });
  }

  // New videos start at 1x again; the one playing keeps its speed.
  function forgetSpeed() {
    return settings.rememberSpeed === 'global'
      ? chrome.storage.local.remove('lastSpeed')
      : updateSite((record) => { delete record.speed; });
  }

  async function updateSite(change) {
    const key = core.siteStorageKey(state.siteKey);
    const record = core.normalizeSite((await chrome.storage.local.get(key))[key]);
    change(record);
    const next = core.normalizeSite(record);
    await (core.isEmptySite(next) ? chrome.storage.local.remove(key) : chrome.storage.local.set({ [key]: next }));
  }

  async function setBlocked(blocked) {
    const current = core.normalizeSettings((await chrome.storage.local.get('global')).global);
    // Unblocking also has to lift a parent domain that covers this site.
    const rest = current.blocklist.filter((entry) => !core.hostMatches(state.siteKey, entry));
    current.blocklist = blocked ? [...rest, state.siteKey] : rest;
    await chrome.storage.local.set({ global: current });
    setTimeout(refresh, 150);
  }

  function showMessage(text) {
    $('message').textContent = text;
    $('message').hidden = !text;
  }

  function render() {
    const reachable = !!state;
    const blocked = !!state?.blocked;
    const live = reachable && !blocked && state.hasMedia;

    $('site-name').textContent = !reachable ? 'Velocity Player'
      : state.siteKey === core.LOCAL_SITE ? 'Local file' : state.siteKey;
    $('status-pill').textContent = !reachable ? '' : blocked ? 'Off' : !live ? 'No media' : state.theater ? 'Theater on' : 'Ready';

    if (!reachable) {
      showMessage('Velocity Player can’t run on this page. If it’s a normal website, reload the tab.');
    } else if (blocked) {
      showMessage('Velocity Player is off on this site.');
    } else if (!live) {
      showMessage('No video or audio here yet. Start playing something and the controls will appear.');
    } else {
      showMessage('');
    }

    $('controls').hidden = !live;
    $('site-rows').hidden = !reachable;
    if (!reachable) {
      return;
    }

    const saved = settings.rememberSpeed === 'site' ? site.speed : settings.rememberSpeed === 'global' ? lastSpeed : null;
    $('saved-row').hidden = blocked || !saved;
    $('saved-text').textContent = saved ? `Saved speed${settings.rememberSpeed === 'site' ? ' for this site' : ''}: ${core.round(saved, 2)}×` : '';

    // From the setting, not the page's last report, which lags a click by a moment.
    $('site-toggle').checked = !core.isHostBlocked([state.siteKey], settings.blocklist);
    $('overlay-row').hidden = blocked || !settings.overlayEnabled;
    $('overlay-toggle').checked = !site.overlayHidden;
    if (!live) {
      return;
    }

    if (!sliding) {
      $('rate-text').textContent = core.formatRate(state.rate);
      $('speed-slider').value = state.rate;
    }
    for (const id of ['slower-btn', 'faster-btn', 'speed-slider']) {
      $(id).disabled = !settings.speedEnabled;
    }
    renderPresets();

    $('fullwindow-btn').disabled = !state.hasVideo || !settings.fullWindowEnabled;
    $('fullwindow-btn').setAttribute('aria-pressed', String(!!state.theater));
    $('pip-btn').disabled = !state.hasVideo;
    $('pip-btn').setAttribute('aria-pressed', String(!!state.pip));
    $('screenshot-btn').disabled = !state.hasVideo;

    // Listed for videos with a stream a cast device could load by itself.
    const casting = state.castState === 'connected';
    $('cast-btn').hidden = !state.castAvailable;
    $('cast-btn').setAttribute('aria-pressed', String(casting));
    $('cast-label').textContent = casting ? `Stop casting to ${state.castDevice || 'the device'}`
      : state.castState === 'connecting' ? 'Connecting… (click to cancel)' : 'Cast to a device';
    $('cast-play-btn').hidden = !casting;
    $('cast-play-label').textContent = `${state.castPlaying ? 'Pause' : 'Play'} on ${state.castDevice || 'the device'}`;
    $('cast-problem').textContent = state.castProblem || '';
    $('cast-problem').hidden = !state.castAvailable || !state.castProblem;

    const volume = typeof state.volume === 'number' ? state.volume : 1;
    $('boost-text').textContent = state.muted ? 'Muted' : `${Math.round(volume * 100)}%`;
    $('boost-down-btn').disabled = volume <= 0;
    $('boost-up-btn').disabled = volume >= core.MAX_VOLUME && !state.muted;

    for (const label of document.querySelectorAll('[data-shortcut]')) {
      label.textContent = core.formatCombo(settings.shortcuts[label.dataset.shortcut], { mac: isMac });
    }
  }

  function renderPresets() {
    const box = $('presets');
    if (box.dataset.values !== settings.presets.join()) {
      box.dataset.values = settings.presets.join();
      box.replaceChildren(...settings.presets.map((value) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.speed = value;
        button.textContent = `${value}×`;
        button.addEventListener('click', () => command('setSpeed', { value }));
        return button;
      }));
    }
    for (const button of box.children) {
      button.disabled = !settings.speedEnabled;
      button.setAttribute('aria-pressed', String(core.ratesEqual(button.dataset.speed, state.rate)));
    }
  }
})();
