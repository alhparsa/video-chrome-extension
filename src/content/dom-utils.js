/*
 * DOM helpers shared by the content-script modules.
 */
(() => {
  const root = (globalThis.VelocityPlayer = globalThis.VelocityPlayer || {});

  const TEXT_ROLES = new Set(['textbox', 'searchbox', 'combobox']);
  const WIDGET_ROLES = new Set([
    'slider', 'spinbutton', 'scrollbar', 'listbox', 'option', 'menu', 'menubar', 'menuitem',
    'menuitemradio', 'menuitemcheckbox', 'tab', 'tablist', 'radio', 'radiogroup', 'tree',
    'treeitem', 'grid', 'gridcell'
  ]);
  const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden']);

  // Class names and ids used by the common player libraries.
  const PLAYER_SELECTORS = [
    '#movie_player', '.html5-video-player', '.video-js', '.jwplayer', '.jw-wrapper', '.plyr',
    '.mejs__container', '.flowplayer', '.vjs-player', '[data-vjs-player]', '.shaka-video-container',
    '.bitmovinplayer-container', '.dplayer', '.art-video-player', 'media-controller', 'media-player'
  ].join(',');

  function isMediaElement(node) {
    return !!node && node.nodeType === 1 && (node.tagName === 'VIDEO' || node.tagName === 'AUDIO');
  }

  // Open roots are visible to everyone; closed ones only through chrome.dom,
  // which is exposed to content scripts. Probing is skipped for built-in tags
  // unless `force` is set, because it is the slow path during a full scan.
  function getShadowRoot(element, force = false) {
    if (!element || element.nodeType !== 1) {
      return null;
    }
    if (element.shadowRoot) {
      return element.shadowRoot;
    }
    if (!force && !element.localName.includes('-')) {
      return null;
    }
    try {
      return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element) || null;
    } catch (_error) {
      return null;
    }
  }

  function composedParent(node) {
    if (!node) {
      return null;
    }
    if (node.parentElement) {
      return node.parentElement;
    }
    const parent = node.parentNode;
    if (parent && parent.nodeType === 11 && parent.host) {
      return parent.host;
    }
    return null;
  }

  // Like Node.contains, but follows shadow hosts.
  function composedContains(ancestor, node) {
    let current = node;
    for (let depth = 0; current && depth < 200; depth += 1) {
      if (current === ancestor) {
        return true;
      }
      current = composedParent(current);
    }
    return false;
  }

  function composedAncestors(node) {
    const chain = [];
    let current = node;
    for (let depth = 0; current && depth < 200; depth += 1) {
      chain.push(current);
      current = composedParent(current);
    }
    return chain;
  }

  function deepActiveElement(doc = document) {
    let active = doc.activeElement;
    for (let depth = 0; active && depth < 20; depth += 1) {
      const shadow = getShadowRoot(active, true);
      if (!shadow || !shadow.activeElement) {
        break;
      }
      active = shadow.activeElement;
    }
    return active || null;
  }

  // What kind of thing has keyboard focus:
  //   'text'        - the user is typing; no shortcut may fire
  //   'widget'      - a control that uses arrows/space/enter itself (a slider,
  //                   a listbox); letters are fine, navigation keys are not
  //   'activatable' - a button or link; Space/Enter belong to it
  //   null          - nothing that needs the keyboard
  function classifyFocus(element) {
    if (!element || element.nodeType !== 1) {
      return null;
    }
    if (element.ownerDocument?.designMode === 'on') {
      return 'text';
    }

    const tag = element.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') {
      return 'text';
    }
    if (tag === 'INPUT') {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      return NON_TEXT_INPUTS.has(type) ? 'widget' : 'text';
    }
    if (element.isContentEditable) {
      return 'text';
    }

    const role = (element.getAttribute('role') || '').toLowerCase();
    if (TEXT_ROLES.has(role)) {
      return 'text';
    }
    if (WIDGET_ROLES.has(role)) {
      return 'widget';
    }
    if (tag === 'BUTTON' || tag === 'SUMMARY' || role === 'button' || role === 'link' || (tag === 'A' && element.hasAttribute('href'))) {
      return 'activatable';
    }
    return null;
  }

  function intersectRect(rect, width, height) {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(width, rect.right);
    const bottom = Math.min(height, rect.bottom);
    if (right <= left || bottom <= top) {
      return null;
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }

  // The element that represents "the player" around a <video>: the box to turn
  // into a full-window view, and the area that counts as hovering the video.
  // Falls back to the video itself when nothing wraps it tightly.
  function findPlayerContainer(video) {
    if (!video || !video.isConnected) {
      return video || null;
    }

    const videoRect = video.getBoundingClientRect();
    if (videoRect.width < 1 || videoRect.height < 1) {
      return video;
    }

    const fits = (element, maxWidthRatio, maxHeightRatio) => {
      const rect = element.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) {
        return 'skip';
      }
      const widthRatio = rect.width / videoRect.width;
      const heightRatio = rect.height / videoRect.height;
      if (widthRatio > maxWidthRatio || heightRatio > maxHeightRatio) {
        return 'stop';
      }
      return widthRatio >= 0.97 && heightRatio >= 0.97 ? 'match' : 'skip';
    };

    let known = null;
    try {
      known = video.closest(PLAYER_SELECTORS);
    } catch (_error) {
      known = null;
    }
    // A library class on an ancestor is a strong hint, but only if the box is
    // still player-shaped (letterboxed video inside it is fine).
    if (known && known !== video && fits(known, 3, 3) !== 'stop') {
      return known;
    }

    let best = video;
    let current = composedParent(video);
    for (let depth = 0; current && depth < 12; depth += 1) {
      if (current === document.body || current === document.documentElement) {
        break;
      }
      const verdict = fits(current, 1.35, 1.5);
      if (verdict === 'stop') {
        break;
      }
      if (verdict === 'match') {
        best = current;
      }
      current = composedParent(current);
    }
    return best;
  }

  // Finds the <iframe> element (in this document, including shadow trees) whose
  // window is `targetWindow`.
  function findFrameElement(targetWindow) {
    const stack = [document];
    const seen = new Set();
    while (stack.length > 0) {
      const scope = stack.pop();
      if (!scope || seen.has(scope)) {
        continue;
      }
      seen.add(scope);

      for (const frame of scope.querySelectorAll('iframe, frame, embed, object')) {
        try {
          if (frame.contentWindow === targetWindow) {
            return frame;
          }
        } catch (_error) {}
      }
      for (const element of scope.querySelectorAll('*')) {
        const shadow = getShadowRoot(element);
        if (shadow) {
          stack.push(shadow);
        }
      }
    }
    return null;
  }

  root.dom = {
    isMediaElement,
    getShadowRoot,
    composedParent,
    composedContains,
    composedAncestors,
    deepActiveElement,
    classifyFocus,
    intersectRect,
    findPlayerContainer,
    findFrameElement
  };
})();
