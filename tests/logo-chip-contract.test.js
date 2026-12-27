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
//
// This contract is parsed, not substring-matched: comments and script
// text never count, declarations must match exactly (no missing, extra,
// or altered values), every wordmark <img> must be a direct child of
// its <a> (the mount the chip selector matches), and every logo page
// must link the stylesheet family that carries its chip. Mutating any
// of those must fail this suite.
const styleFiles = [
  'tailwind.input.css',
  'output.css',
  'site.css',
  path.join('calm', 'index.html'),
  '500.html',
];

// Pages whose logo depends on the chip, with the stylesheet family each
// one must link (null = the chip is in the page's inline <style>).
const logoPages = [
  { page: 'index.html', stylesheet: './output.css' },
  { page: 'pricing.html', stylesheet: './output.css' },
  { page: 'terms.html', stylesheet: './output.css' },
  { page: 'privacy.html', stylesheet: './output.css' },
  { page: 'support.html', stylesheet: './output.css' },
  { page: 'cookies.html', stylesheet: './output.css' },
  { page: 'delete-account.html', stylesheet: './output.css' },
  { page: 'delete-data.html', stylesheet: './output.css' },
  { page: 'retention-schedule.html', stylesheet: './site.css' },
  { page: 'service-provider-disclosure.html', stylesheet: './site.css' },
  { page: path.join('calm', 'index.html'), stylesheet: null },
  { page: '500.html', stylesheet: null },
];

const chipSelector = 'a:has(>img[src*=liaison-wordmark-dark])';
const chipDeclarations = {
  background: '#0b0f1e',
  'border-radius': '10px',
  padding: '6px 10px',
  'print-color-adjust': 'exact',
  '-webkit-print-color-adjust': 'exact',
  'forced-color-adjust': 'none',
};

// Topbar width compensation: the chip adds 20px of horizontal padding
// to the brand link, which pushed the 500 / retention /
// service-provider topbars off a 375px viewport and worsened support
// at 320px. Each affected family compensates exactly as declared here;
// removing or altering any of it must fail this suite.
const compensationRules = {
  'tailwind.input.css': [
    {
      context: '@media (max-width:479px)',
      selectors: ['.topbar a:has(>img[src*=liaison-wordmark-dark])'],
      declarations: { 'min-width': '0', 'flex-shrink': '1' },
    },
    {
      context: '@media (max-width:479px)',
      selectors: ['.topbar a:has(>img[src*=liaison-wordmark-dark])>img'],
      declarations: {
        'min-width': '0',
        'max-width': '100%',
        'object-fit': 'contain',
      },
    },
  ],
  'output.css': [
    {
      context: '@media (max-width:479px)',
      selectors: ['.topbar a:has(>img[src*=liaison-wordmark-dark])'],
      declarations: { 'min-width': '0', 'flex-shrink': '1' },
    },
    {
      context: '@media (max-width:479px)',
      selectors: ['.topbar a:has(>img[src*=liaison-wordmark-dark])>img'],
      declarations: {
        'min-width': '0',
        'max-width': '100%',
        'object-fit': 'contain',
      },
    },
  ],
  'site.css': [
    {
      context: '',
      selectors: ['.brand-lockup'],
      declarations: {
        display: 'inline-flex',
        'align-items': 'center',
        'min-width': '0',
        flex: '0 1 min(46vw,208px)',
      },
    },
    {
      context: '',
      selectors: ['.brand-wordmark'],
      declarations: {
        width: '188px',
        'max-width': 'min(calc(46vw - 20px),188px,100%)',
        height: 'auto',
      },
    },
    {
      context: '',
      selectors: ['.topbar-inner>nav', '.topbar-inner>.cta-row'],
      declarations: { 'flex-shrink': '100' },
    },
  ],
  '500.html': [
    {
      context: '',
      selectors: ['.brand'],
      declarations: {
        display: 'inline-flex',
        'align-items': 'center',
        'min-width': '0',
        flex: '0 1 min(42vw,208px)',
      },
    },
    {
      context: '',
      selectors: ['.brand-mark'],
      declarations: {
        width: '188px',
        'max-width': 'min(calc(42vw - 20px),100%)',
        height: 'auto',
      },
    },
    {
      context: '@media (max-width:359px)',
      selectors: ['.topbar .nav-link'],
      declarations: { display: 'none' },
    },
  ],
};

// --- CSS parsing -------------------------------------------------------

function stripCssComments(css) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    if (css.startsWith('/*', i)) {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
    } else if (css[i] === '"' || css[i] === "'") {
      const quote = css[i];
      let j = i + 1;
      while (j < css.length && css[j] !== quote) {
        if (css[j] === '\\') j += 1;
        j += 1;
      }
      out += css.slice(i, j + 1);
      i = j + 1;
    } else {
      out += css[i];
      i += 1;
    }
  }
  return out;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function normalizeSelector(selector) {
  return selector
    .trim()
    .replace(/["']/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([>+~])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s*([*^$|~]?=)\s*/g, '$1');
}

function normalizeContext(prelude) {
  return prelude
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*:\s*/g, ':');
}

function normalizeValue(value) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/,\s+/g, ',')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')');
}

function parseDeclarations(body) {
  const declarations = {};
  let count = 0;
  for (const part of splitTopLevel(body, ';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    assert.ok(colon > 0, `unparseable declaration: ${trimmed}`);
    const property = trimmed.slice(0, colon).trim().toLowerCase();
    declarations[property] = normalizeValue(trimmed.slice(colon + 1));
    count += 1;
  }
  return { declarations, count };
}

// Returns [{ context, selectors, declarations }] for every style rule,
// recursing into @media / @layer / @supports. Comments are stripped
// first, so a commented-out rule never counts.
function parseCssRules(css, context = [], rules = []) {
  const text = stripCssComments(css);
  let i = 0;
  while (i < text.length) {
    // Read the prelude up to a top-level '{' or ';'.
    let depth = 0;
    let quote = null;
    const start = i;
    while (i < text.length) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth += 1;
      else if (ch === ')' || ch === ']') depth -= 1;
      else if (depth === 0 && (ch === '{' || ch === ';')) break;
      i += 1;
    }
    const prelude = text.slice(start, i).trim();
    if (i >= text.length) break;
    if (text[i] === ';') {
      i += 1; // @import / @tailwind statement: no declarations to check.
      continue;
    }
    // Find the matching close brace.
    let braceDepth = 0;
    quote = null;
    const bodyStart = i + 1;
    while (i < text.length) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth === 0) break;
      }
      i += 1;
    }
    const body = text.slice(bodyStart, i);
    i += 1;
    if (!prelude) continue;
    if (/^@(media|layer|supports)\b/i.test(prelude)) {
      parseCssRules(body, [...context, normalizeContext(prelude)], rules);
    } else if (/^@/.test(prelude)) {
      // @font-face and friends: recorded so color-scheme cannot hide in
      // one, but keyframe bodies are not declaration blocks.
      if (!/^@(-webkit-)?keyframes\b/i.test(prelude)) {
        const parsed = parseDeclarations(body);
        rules.push({
          context,
          selectors: [normalizeContext(prelude)],
          declarations: parsed.declarations,
          declarationCount: parsed.count,
        });
      }
    } else {
      const parsed = parseDeclarations(body);
      rules.push({
        context,
        selectors: splitTopLevel(prelude, ',').map(normalizeSelector),
        declarations: parsed.declarations,
        declarationCount: parsed.count,
      });
    }
  }
  return rules;
}

function styleTextFor(file) {
  const raw = fs.readFileSync(path.join(repoRoot, file), 'utf8');
  if (!file.endsWith('.html')) return raw;
  const blocks = [...raw.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(
    (match) => match[1]
  );
  assert.ok(blocks.length > 0, `${file} should carry an inline <style>`);
  return blocks.join('\n');
}

function rulesFor(file) {
  return parseCssRules(styleTextFor(file));
}

// The context a rule effectively applies in, ignoring cascade layers
// (tailwind.input.css puts base rules in @layer base; the shipped
// output.css is the same rules flattened).
function effectiveContext(rule) {
  return rule.context.filter((entry) => !entry.startsWith('@layer')).join(' ');
}

function assertExactRule(file, rules, expected) {
  const matches = rules.filter(
    (rule) =>
      effectiveContext(rule) === expected.context &&
      rule.selectors.length === expected.selectors.length &&
      expected.selectors.every((selector) => rule.selectors.includes(selector))
  );
  assert.equal(
    matches.length,
    1,
    `${file} should carry exactly one rule ${expected.selectors.join(', ')}` +
      (expected.context ? ` in ${expected.context}` : '') +
      `, found ${matches.length}`
  );
  assert.equal(
    matches[0].declarationCount,
    Object.keys(matches[0].declarations).length,
    `${file} rule ${expected.selectors.join(', ')} must not repeat a declaration`
  );
  assert.deepEqual(
    matches[0].declarations,
    expected.declarations,
    `${file} rule ${expected.selectors.join(', ')} declarations must match exactly`
  );
}

// --- HTML parsing ------------------------------------------------------

const voidElements = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

function parseAttributes(text) {
  const attributes = {};
  const pattern = /([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    attributes[match[1].toLowerCase()] =
      match[2] ?? match[3] ?? match[4] ?? '';
  }
  return attributes;
}

// Tokenizes tags (comments and script/style bodies removed first, so a
// wordmark mentioned there never counts) and reports every wordmark
// <img> with its parent tag, plus every stylesheet <link> href.
function inspectPage(page) {
  const raw = fs.readFileSync(path.join(repoRoot, page), 'utf8');
  const html = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const stack = [];
  const wordmarkImages = [];
  const stylesheetHrefs = [];
  const tagPattern = /<(\/?)([a-zA-Z][\w-]*)\b([^>]*)>/g;
  let match;
  while ((match = tagPattern.exec(html)) !== null) {
    const [, closing, rawTag, attributeText] = match;
    const tag = rawTag.toLowerCase();
    if (closing) {
      const index = stack.lastIndexOf(tag);
      if (index !== -1) stack.length = index;
      continue;
    }
    const attributes = parseAttributes(attributeText);
    if (tag === 'img' && (attributes.src || '').includes('liaison-wordmark-dark')) {
      wordmarkImages.push({ src: attributes.src, parent: stack[stack.length - 1] });
    }
    if (
      tag === 'link' &&
      (attributes.rel || '').toLowerCase().split(/\s+/).includes('stylesheet')
    ) {
      stylesheetHrefs.push(attributes.href || '');
    }
    if (!voidElements.has(tag) && !/\/\s*$/.test(attributeText)) {
      stack.push(tag);
    }
  }
  return { wordmarkImages, stylesheetHrefs };
}

// --- Contract ----------------------------------------------------------

for (const file of styleFiles) {
  test(`logo backing chip present with exact declarations in ${file}`, () => {
    const rules = rulesFor(file);

    assertExactRule(file, rules, {
      context: '',
      selectors: [chipSelector],
      declarations: chipDeclarations,
    });

    const colorSchemes = rules.flatMap((rule) =>
      'color-scheme' in rule.declarations
        ? [{ context: effectiveContext(rule), value: rule.declarations['color-scheme'] }]
        : []
    );
    assert.ok(
      colorSchemes.some(
        (entry) => entry.context === '' && entry.value === 'dark'
      ),
      `${file} should declare color-scheme: dark unconditionally`
    );
    assert.ok(
      colorSchemes.every((entry) => entry.value === 'dark'),
      `${file} must not declare any color-scheme other than dark`
    );
  });

  for (const expected of compensationRules[file] || []) {
    test(`topbar width compensation ${expected.selectors.join(', ')} in ${file}`, () => {
      assertExactRule(file, rulesFor(file), expected);
    });
  }
}

for (const { page, stylesheet } of logoPages) {
  test(`${page} mounts the wordmark as a > img and links its chip family`, () => {
    const { wordmarkImages, stylesheetHrefs } = inspectPage(page);

    assert.ok(
      wordmarkImages.length > 0,
      `${page} should render at least one liaison-wordmark-dark img`
    );
    for (const image of wordmarkImages) {
      assert.equal(
        image.parent,
        'a',
        `${page} wordmark img (${image.src}) must be a direct child of ` +
          `an <a> for the chip selector to match, found parent <${image.parent}>`
      );
    }

    if (stylesheet !== null) {
      assert.equal(
        stylesheetHrefs.filter((href) => href === stylesheet).length,
        1,
        `${page} should link ${stylesheet} exactly once ` +
          `(stylesheet links found: ${stylesheetHrefs.join(', ') || 'none'})`
      );
    }
  });
}
