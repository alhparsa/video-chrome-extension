/*
 * Settings page. Every change is saved straight away; there is no save button.
 */
(() => {
  const core = globalThis.VelocityPlayer.core;
  const $ = (id) => document.getElementById(id);
  const isMac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');

  // Shown in seconds, stored in milliseconds.
  const SECONDS = new Set(['overlayTimeout']);

  let settings = core.normalizeSettings(null);
  let recording = null; // id of the shortcut waiting for a key
  let queue = Promise.resolve();
  let savedTimer = 0;
  let resetTimer = 0;

  init().catch((error) => {
    console.warn('Velocity Player: settings failed to load', error);
    $('save-state').textContent = 'Could not load your settings. Reload this page.';
  });

  async function init() {
    settings = core.normalizeSettings((await chrome.storage.local.get('global')).global);
    buildPositions();
    buildShortcuts();
    wire();
    render();
    await Promise.all([renderSites(), renderCommand()]);
  }

  // Changes go through a queue and start from what is stored, so two quick
  // edits, or an edit in the popup, cannot undo each other.
  function save(change) {
    queue = queue.then(async () => {
      const current = core.normalizeSettings((await chrome.storage.local.get('global')).global);
      settings = core.normalizeSettings({ ...current, ...(typeof change === 'function' ? change(current) : change) });
      await chrome.storage.local.set({ global: settings });
      render();
      showSaved();
    }).catch((error) => {
      console.warn('Velocity Player: saving failed', error);
      clearTimeout(savedTimer);
      $('save-state').textContent = 'Could not save. Try again.';
    });
    return queue;
  }

  function showSaved() {
    $('save-state').textContent = 'Saved';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { $('save-state').textContent = ''; }, 1500);
  }

  function wire() {
    for (const input of document.querySelectorAll('[data-setting]')) {
      input.addEventListener('change', () => save({ [input.dataset.setting]: readInput(input) }).then(() => writeInput(input)));
    }

    $('block-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const host = core.parseHostEntry($('block-input').value);
      $('block-error').hidden = !!host;
      if (!host) {
        $('block-error').textContent = 'Enter a site address, such as example.com.';
        return;
      }
      $('block-input').value = '';
      save((current) => ({ blocklist: [...current.blocklist, host] }));
    });

    $('command-btn').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

    $('reset-btn').addEventListener('click', () => {
      const button = $('reset-btn');
      clearTimeout(resetTimer);
      if (button.dataset.armed !== 'true') {
        button.dataset.armed = 'true';
        button.textContent = 'Click again to reset, including blocked sites';
        resetTimer = setTimeout(disarmReset, 4000);
        return;
      }
      disarmReset();
      save(() => core.normalizeSettings(null)).then(() => document.querySelectorAll('[data-setting]').forEach(writeInput));
    });

    document.addEventListener('keydown', onKeyDown, true);

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') {
        return;
      }
      if (changes.global) {
        settings = core.normalizeSettings(changes.global.newValue);
        render();
      }
      if (Object.keys(changes).some((key) => core.siteKeyFromStorageKey(key))) {
        renderSites();
      }
    });
    window.addEventListener('focus', renderCommand);
  }

  function disarmReset() {
    $('reset-btn').dataset.armed = 'false';
    $('reset-btn').textContent = 'Reset all settings';
  }

  function readInput(input) {
    const name = input.dataset.setting;
    if (input.type === 'checkbox') {
      return input.checked;
    }
    if (name === 'presets') {
      return core.parsePresets(input.value);
    }
    if (input.type === 'number') {
      // An emptied field goes back to the default.
      return input.value.trim() === '' ? undefined : Number(input.value) * (SECONDS.has(name) ? 1000 : 1);
    }
    return input.value;
  }

  function writeInput(input) {
    const name = input.dataset.setting;
    const value = settings[name];
    if (input.type === 'checkbox') {
      input.checked = value;
    } else if (name === 'presets') {
      input.value = value.join(', ');
    } else {
      input.value = SECONDS.has(name) ? value / 1000 : value;
    }
  }

  function render() {
    for (const input of document.querySelectorAll('[data-setting]')) {
      // Leave the field being typed in alone.
      if (input !== document.activeElement || input.type === 'checkbox') {
        writeInput(input);
      }
    }
    for (const row of document.querySelectorAll('[data-needs]')) {
      const off = !settings[row.dataset.needs];
      row.setAttribute('aria-disabled', String(off));
      row.querySelectorAll('input, button').forEach((control) => { control.disabled = off; });
    }
    renderPosition();
    renderShortcuts();
    renderBlocklist();
  }

  // ---- Position ------------------------------------------------------------

  function buildPositions() {
    const spots = ['top-left', 'top-center', 'top-right', 'middle-left', null, 'middle-right', 'bottom-left', 'bottom-center', 'bottom-right'];
    $('position').append(...spots.map((name) => {
      if (!name) {
        return document.createElement('span');
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.position = name;
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-label', name.replace('-', ' '));
      button.addEventListener('click', () => save({ overlayPos: { ...core.OVERLAY_POSITIONS[name] } }));
      return button;
    }));
    $('position').addEventListener('keydown', (event) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!step) {
        return;
      }
      event.preventDefault();
      const buttons = [...$('position').querySelectorAll('button')];
      const next = buttons[(buttons.indexOf(document.activeElement) + step + buttons.length) % buttons.length];
      next.focus();
      next.click();
    });
  }

  function renderPosition() {
    const current = core.positionName(settings.overlayPos);
    [...$('position').querySelectorAll('button')].forEach((button, index) => {
      const checked = button.dataset.position === current;
      button.setAttribute('aria-checked', String(checked));
      button.tabIndex = checked || (current === 'custom' && index === 0) ? 0 : -1;
    });
  }

  // ---- Shortcuts -----------------------------------------------------------

  function buildShortcuts() {
    $('shortcut-grid').append(...core.SHORTCUT_ACTIONS.map((action) => {
      const row = document.createElement('div');
      row.className = 'shortcut';
      const text = document.createElement('span');
      text.className = 'text';
      text.textContent = action.label;
      const error = document.createElement('span');
      error.className = 'error';
      error.hidden = true;
      text.append(error);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'key';
      button.dataset.shortcut = action.id;
      button.addEventListener('click', () => { recording = action.id; renderShortcuts(); });
      button.addEventListener('blur', () => {
        if (recording === action.id) {
          recording = null;
          renderShortcuts();
        }
      });
      row.append(text, button);
      return row;
    }));
  }

  function onKeyDown(event) {
    if (!recording || event.key === 'Tab') {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const id = recording;
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
    if (plain && event.code === 'Escape') {
      recording = null;
      renderShortcuts();
      return;
    }
    const clear = plain && (event.code === 'Backspace' || event.code === 'Delete');
    const combo = clear ? '' : core.normalizeCombo(core.comboFromEvent(event));
    if (!clear && !combo) {
      return; // a modifier on its own: wait for the rest
    }
    recording = null;
    save((current) => ({ shortcuts: { ...current.shortcuts, [id]: combo } }));
  }

  function renderShortcuts() {
    const conflicts = new Map();
    for (const { first, second } of core.findShortcutConflicts(settings.shortcuts)) {
      conflicts.set(second, `Already used for “${core.ACTION_BY_ID.get(first).label}”`);
    }
    for (const button of $('shortcut-grid').querySelectorAll('.key')) {
      const id = button.dataset.shortcut;
      const label = core.ACTION_BY_ID.get(id).label;
      const combo = core.formatCombo(settings.shortcuts[id], { mac: isMac });
      button.dataset.recording = String(recording === id);
      button.dataset.empty = String(!combo);
      button.textContent = recording === id ? 'Press a key' : combo || 'None';
      button.setAttribute('aria-label', `${label}: ${button.textContent}`);
      const error = button.parentElement.querySelector('.error');
      error.textContent = conflicts.get(id) || '';
      error.hidden = !conflicts.has(id);
    }
  }

  async function renderCommand() {
    const commands = await chrome.commands.getAll();
    $('command-btn').textContent = commands.find((item) => item.name === 'toggle-fullwindow')?.shortcut || 'Not set';
  }

  // ---- Sites ---------------------------------------------------------------

  function listItem(text, action, onClick) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = text;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action;
    button.setAttribute('aria-label', `${action} ${text}`);
    button.addEventListener('click', onClick);
    item.append(label, button);
    return item;
  }

  const siteName = (key) => (key === core.LOCAL_SITE ? 'Local files' : key);

  function renderBlocklist() {
    $('blocklist').replaceChildren(...settings.blocklist.map((host) => (
      listItem(siteName(host), 'Unblock', () => save((current) => ({ blocklist: current.blocklist.filter((entry) => entry !== host) })))
    )));
  }

  async function renderSites() {
    const items = Object.entries(await chrome.storage.local.get(null))
      .map(([key, value]) => ({ key, name: core.siteKeyFromStorageKey(key), site: core.normalizeSite(value) }))
      .filter(({ name, site }) => name && !core.isEmptySite(site))
      .sort((a, b) => a.name.localeCompare(b.name));

    $('sites-panel').hidden = items.length === 0;
    $('sites').replaceChildren(...items.map(({ key, name, site }) => {
      const details = [
        site.speed && core.formatRate(site.speed),
        site.overlayHidden && 'controls hidden',
        site.overlayPos && 'controls moved'
      ].filter(Boolean).join(', ');
      return listItem(`${siteName(name)} · ${details}`, 'Forget', () => chrome.storage.local.remove(key));
    }));
  }
})();
