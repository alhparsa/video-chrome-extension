const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const HANDLE = 'alhparsa';
const URL = `https://buymeacoffee.com/${HANDLE}`;

test('the support link is the same everywhere it appears', () => {
  for (const page of ['src/popup/popup.html', 'src/options/options.html']) {
    const html = read(page);
    const link = /<a id="coffee-link"[^>]*>/.exec(html);
    assert.ok(link, `${page} has no #coffee-link`);
    assert.ok(link[0].includes(`href="${URL}"`), `${page} points somewhere else: ${link[0]}`);
    // Opens in a new tab without handing the new page a reference back.
    assert.ok(link[0].includes('target="_blank"'), page);
    assert.ok(link[0].includes('rel="noopener noreferrer"'), page);
  }

  assert.ok(read('README.md').includes(URL), 'README does not link to it');
  // What makes GitHub show the Sponsor button on the repository.
  assert.equal(read('.github/FUNDING.yml').trim(), `buy_me_a_coffee: ${HANDLE}`);
});

test('the link adds no remote assets or scripts to the extension pages', () => {
  // The Buy Me a Coffee widget and button images are hosted remotely; the
  // extension must keep to a plain link and a bundled icon.
  for (const page of ['src/popup/popup.html', 'src/options/options.html']) {
    const html = read(page);
    assert.doesNotMatch(html, /<script[^>]+src="https?:/i, `${page} loads a remote script`);
    assert.doesNotMatch(html, /<(img|link|iframe)[^>]+(src|href)="https?:/i, `${page} loads a remote asset`);
  }
});
