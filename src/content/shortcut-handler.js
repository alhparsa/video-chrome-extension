/*
 * Keyboard shortcuts.
 *
 * Rules that keep this from fighting the browser, the page and the user:
 *   - A shortcut matches only with exactly its own modifiers. "F" never fires
 *     for Cmd+F / Ctrl+F / Alt+F, so browser shortcuts keep working.
 *   - Nothing fires while the user is typing (inputs, editors, including ones
 *     inside shadow DOM), and controls that use arrows/space keep those keys.
 *   - A key is only taken from the page when the action really applies; in
 *     that case the matching keypress/keyup are taken too, so the page does
 *     not act on half of a key stroke.
 *   - Holding a key repeats only for actions where that makes sense.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});
  const core = root.core;
  const dom = root.dom;

  const NAVIGATION_CODES = new Set([
    'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'Enter', 'NumpadEnter',
    'Home', 'End', 'PageUp', 'PageDown', 'Tab'
  ]);
  const ACTIVATION_CODES = new Set(['Space', 'Enter', 'NumpadEnter']);

  function createShortcutHandler({ getSettings, isContextAlive, dispatch, onEscape }) {
    // Codes of keys whose keydown we consumed and that are still held down.
    const held = new Set();
    let shortcutMap = core.buildShortcutMap(getSettings().shortcuts);
    let bound = false;

    function onKeyDown(event) {
      if (!isContextAlive()) {
        return;
      }
      if (!event.repeat) {
        // A fresh press: forget any stale state for this key (its keyup may
        // have gone to another window).
        held.delete(event.code);
      }
      if (!event.isTrusted || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }

      const combo = core.comboFromEvent(event);
      if (!combo) {
        return;
      }

      if (combo === 'Escape') {
        if (!event.repeat && onEscape()) {
          consume(event);
        }
        return;
      }

      const actionId = shortcutMap.get(combo);
      if (!actionId) {
        return;
      }

      const focus = dom.classifyFocus(dom.deepActiveElement(document));
      if (focus === 'text') {
        return;
      }
      if (focus === 'widget' && NAVIGATION_CODES.has(event.code)) {
        return;
      }
      // Space and Enter belong to a focused button or link. The exception is
      // play / pause for a cast device: it only takes its key while a cast is
      // running, and then a press of Space is meant for the device even if
      // the page's play button happens to have the focus.
      if (focus === 'activatable' && ACTIVATION_CODES.has(event.code) && actionId !== 'castPlayPause') {
        return;
      }

      if (event.repeat && !core.ACTION_BY_ID.get(actionId).repeat) {
        // Still our key press; just do not fire the action again.
        if (held.has(event.code)) {
          swallow(event);
        }
        return;
      }

      if (dispatch(actionId)) {
        consume(event);
      }
    }

    function onKeyFollowUp(event) {
      if (!held.has(event.code)) {
        return;
      }
      swallow(event);
      if (event.type === 'keyup') {
        held.delete(event.code);
      }
    }

    function consume(event) {
      held.add(event.code);
      swallow(event);
    }

    function swallow(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    function onBlur() {
      held.clear();
    }

    // Safe to call repeatedly; re-adding an identical listener is a no-op.
    function bind() {
      bound = true;
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('keypress', onKeyFollowUp, true);
      window.addEventListener('keyup', onKeyFollowUp, true);
      window.addEventListener('blur', onBlur, true);
    }

    function refresh() {
      shortcutMap = core.buildShortcutMap(getSettings().shortcuts);
    }

    function destroy() {
      if (!bound) {
        return;
      }
      bound = false;
      held.clear();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keypress', onKeyFollowUp, true);
      window.removeEventListener('keyup', onKeyFollowUp, true);
      window.removeEventListener('blur', onBlur, true);
    }

    return { bind, refresh, destroy };
  }

  root.shortcutHandler = { createShortcutHandler };
})();
