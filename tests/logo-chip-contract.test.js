const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

// The wordmark raster is white/cyan on transparency. In print (page
// backgrounds dropped) and in a light forced-colors theme it would
// vanish on white, so every style family carries a dark backing chip
// on the logo link plus a dark color-scheme. Four families, five files:
// tailwind.input.css is the source and output.css its shipped twin,
// site.css serves retention/service-provider, and calm + 500 are inline.
const styleFiles = [
  'tailwind.input.css',
  'output.css',
  'site.css',
  path.join('calm', 'index.html'),
  '500.html',
];

// Pages whose logo depends on the chip being present in their family.
const logoPages = [
  'index.html',
  'pricing.html',
  'terms.html',
  'privacy.html',
  'support.html',
  'cookies.html',
  'delete-account.html',
  'delete-data.html',
  'retention-schedule.html',
  'service-provider-disclosure.html',
  path.join('calm', 'index.html'),
  '500.html',
];

function normalize(css) {
  return css.toLowerCase().replace(/[\s"']/g, '');
}

const chipSelector = 'a:has(>img[src*=liaison-wordmark-dark])';
const chipDeclarations = [
  'background:#0b0f1e',
  'border-radius:10px',
  'padding:6px10px',
  'print-color-adjust:exact',
  '-webkit-print-color-adjust:exact',
  'forced-color-adjust:none',
];

for (const file of styleFiles) {
  test(`logo backing chip present in ${file}`, () => {
    const css = normalize(fs.readFileSync(path.join(repoRoot, file), 'utf8'));

    const occurrences = css.split(chipSelector).length - 1;
    assert.equal(
      occurrences,
      1,
      `${file} should carry exactly one logo chip rule, found ${occurrences}`
    );

    const ruleStart = css.indexOf(chipSelector);
    const rule = css.slice(ruleStart, css.indexOf('}', ruleStart));
    for (const declaration of chipDeclarations) {
      assert.ok(
        rule.includes(declaration),
        `${file} logo chip rule should declare ${declaration}`
      );
    }

    assert.ok(
      css.includes('color-scheme:dark'),
      `${file} should declare color-scheme: dark`
    );
  });
}

test('every logo page still renders the dark wordmark the chip backs', () => {
  for (const page of logoPages) {
    const html = fs.readFileSync(path.join(repoRoot, page), 'utf8');
    assert.ok(
      html.includes('liaison-wordmark-dark'),
      `${page} should reference the liaison-wordmark-dark logo`
    );
  }
});
