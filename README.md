# Velocity Player

[![Buy me a coffee](https://img.shields.io/badge/Buy%20me%20a%20coffee-ffdd00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/alhparsa)

A Manifest V3 Chrome extension that adds speed, seeking, theater mode, picture-in-picture, A–B looping, frame stepping, screenshots and volume boost to video and audio on any website. Everything runs locally; there is no backend.

## Install (development)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** and select this repository.

After pulling changes, press **Reload** on the extension's card. Open tabs pick up the new version without being refreshed.

## Default shortcuts

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `S` / `A` | Faster / slower | `F` | Theater mode (fills the window) |
| `D` | Back to 1× | `P` | Picture in picture |
| `Z` | Toggle between 1× and your speed | `X` | Save a screenshot |
| `←` / `→` | Skip back / forward | `R` | A–B loop: start, end, clear |
| `,` / `.` | Previous / next frame | `V` | Show / hide the on-video controls |
| `Q` / `W` | Volume boost up / down | `Esc` | Leave theater mode |

Every shortcut can be changed or cleared in Settings, including combinations such as `Shift+S`. `Alt+Shift+F` toggles theater mode from anywhere in Chrome (change it at `chrome://extensions/shortcuts`).

### When a key is (not) taken from the page

- A shortcut fires only with **exactly** its own keys. `F` never reacts to `Cmd+F`, `Ctrl+F` or `Alt+F`, so browser shortcuts keep working.
- Nothing fires while you are typing: inputs, text areas, rich editors, and fields inside shadow DOM. Sliders, lists and buttons keep their arrow/space/enter keys.
- Keys are only taken when there is something you are plausibly watching: media playing with sound, a video you clicked, or a large on-screen player. Muted looping clips (GIF-style videos, hero backgrounds), small muted feed videos and sounds that never played leave the keyboard to the page.
- If the video is inside an iframe, keys pressed in the surrounding page (or another frame) are forwarded to it.

## Speed memory

The speed you set is remembered and applied to the next video automatically: after a reload, when a site swaps the video in place, or when it creates a new player. Settings offers three modes: per website (default), everywhere, or off. Setting the speed back to 1× forgets it, so the site's own speed menu is in charge again. A speed picked in the site's own menu is respected for that video but not saved.

## On-video controls

Pointing at a video shows a small bar: slower, current speed (click to reset), faster, theater mode. A speed badge stays visible while the speed is not 1×.

- **Move it:** drag the bar anywhere on the video; the position is kept per site. Double-click the dotted grip to reset. The default corner is set in Settings.
- **Hide it:** the `×` hides the bar on that site (`V` or the popup brings it back). Settings can turn the bar, the badge and the key-press confirmation off everywhere.

## Project layout

```
manifest.json
src/shared/core.js            Pure logic shared by every context (settings, key combos, hosts, targeting rules)
src/content/                  Content scripts, one instance per frame
  main.js                       wiring, actions, messaging
  media-detector.js             finds media (incl. shadow DOM) and picks the target
  shortcut-handler.js           keyboard rules
  speed-controller.js           speed, memory, seeking, frame stepping
  video-display.js              theater mode (top layer) and picture in picture
  overlay-ui.js                 on-video bar and confirmations
  audio-engine.js, loop-controller.js, screenshot.js, storage-bridge.js, dom-utils.js
src/background/service-worker.js   Per-tab coordination between frames, badge, popup state
src/popup/, src/options/      Toolbar popup and settings page
tests/                        Unit tests, Playwright end-to-end tests, fixture pages
store/, assets/               Chrome Web Store listing material and icon sources
```

Storage (`chrome.storage.local`): `global` holds the settings, `site:<host>` holds per-site overrides (`speed`, `overlayHidden`, `overlayPos`), `lastSpeed` backs the "everywhere" memory mode.

## Tests

```bash
npm install
npx playwright install chromium   # first time only
npm test                          # unit tests + end-to-end tests
npm run test:live                 # optional: checks against the real YouTube (needs network)
```

The end-to-end tests load the unpacked extension into Playwright's Chromium (branded Chrome no longer accepts `--load-extension`) and drive real pages served from `tests/fixtures/`. The video fixtures are generated on the first run. To test a packaged build, unzip it and run `EXTENSION_DIR=/path/to/unzipped npm run test:e2e`.

## Packaging

```bash
npm run build     # writes velocity-player-v<version>.zip with manifest.json, icons/ and src/ only
```

## Support

Velocity Player is free and has no ads or tracking. If it saves you time, you can [buy me a coffee](https://buymeacoffee.com/alhparsa). The same link is in the popup and on the settings page.

## Known limits

- Pages extensions cannot touch (`chrome://`, the Chrome Web Store, the built-in PDF viewer) are out of reach.
- Audio that a site plays from an element it never adds to the page cannot be detected.
- Volume boost is refused for DRM-protected media and for cross-origin media served without CORS, because routing those through Web Audio would silence them.
- Screenshots are blocked by the browser for cross-origin video without CORS, and come out black for DRM-protected video.
- A player that puts its own speed back on every change wins after a few attempts; the extension does not fight it indefinitely.
- After the extension is reloaded or updated, a tab that was already open keeps working, but a site that listens for keys on `window` in the capture phase will see them before the extension does until the tab is refreshed.
