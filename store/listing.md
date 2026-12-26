# Chrome Web Store listing

Copy each field into the developer dashboard.

## Store listing tab

**Name** (from `manifest.json`): Velocity Player

**Summary** (the `description` in `manifest.json`, 132 characters max):

> Speed up web video, fill the window, loop a section, step by frame and save screenshots, all with simple keyboard shortcuts.

**Description**: paste `store/description.txt`

**Language**: English

**Images**

| Field | File |
| --- | --- |
| Store icon (also ships in the ZIP) | `icons/icon128.png` |
| Screenshots, in order | `store/screenshots/1-speed.png` to `5-customize.png` |
| Small promo tile | `store/promo/small-440x280.png` |
| Marquee promo tile | `store/promo/marquee-1400x560.png` |

## Privacy tab

**Single purpose**

> Velocity Player gives people playback controls for video and audio on the web pages they visit: speed, theater mode, picture in picture, looping, frame stepping, frame capture and volume.

**Permission justifications**

`storage`
> Saves the user's settings on their device: speed and skip steps, keyboard shortcuts, display choices, blocked sites, and the speed and control position chosen on each site.

`scripting`
> Loads the extension's own bundled controls into tabs that were already open when it is installed or updated, so people don't have to reload them.

Host permissions (all URLs)
> Video and audio players appear on sites of every kind, often inside embedded frames, so the controls cannot be limited to a fixed list of sites. The script only finds media elements, shows playback controls and responds to the user's shortcuts. It does not collect or send page content, and users can block any site in Settings.

**Remote code**: No, all code is in the package.

**Data usage**: leave every data type unchecked, then tick the certifications after reading them.

**Privacy policy URL**: publish `store/privacy-policy.md` at a public address and paste the link.

## Rebuilding the images

```bash
node store/src/check.js     # checks every advertised shortcut
node store/src/capture.js   # captures the extension on YouTube
node store/src/compose.js   # writes screenshots/ and promo/
```
