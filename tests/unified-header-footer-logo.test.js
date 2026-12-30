const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

const LABELS = [
  'Home',
  'Try Demo',
  'How It Works',
  'Why Not ChatGPT',
  'Pricing',
  'Guides',
  'Support',
  'FAQ',
];

const scenarioPages = fs
  .readdirSync(path.join(repoRoot, 'scenarios'))
  .filter((f) => f.endsWith('.html'))
  .sort()
  .map((f) => path.join('scenarios', f));

// Every content page carries the unified header. Redirect stubs
// (meta-refresh, no header), the noindex deck slides, and the noindex
// redesign prototype are classified separately below, not dropped.
const contentPages = [
  'index.html',
  path.join('calm', 'index.html'),
  'pricing.html',
  'privacy.html',
  'terms.html',
  'cookies.html',
  'support.html',
  'delete-data.html',
  'delete-account.html',
  'retention-schedule.html',
  'service-provider-disclosure.html',
  '500.html',
  ...scenarioPages,
];

function headerOf(page) {
  const match = read(page).match(/<header\b[\s\S]*?<\/header>/i);
  assert.ok(match, `${page} should carry a <header>`);
  return match[0];
}

function linkLabels(html) {
  return [...html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].map((m) =>
    m[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

test('scenario census is complete', () => {
  assert.equal(scenarioPages.length, 33);
  assert.equal(contentPages.length, 45);
});

for (const page of contentPages) {
  test(`${page} unified header: 8-link union, Sign In, register CTA`, () => {
    const header = headerOf(page);
    const labels = linkLabels(header).filter((l) => LABELS.includes(l));
    // Desktop row and mobile menu both carry the union, in order.
    assert.deepEqual(
      labels.slice(0, 8),
      LABELS,
      `${page} desktop nav order`
    );
    assert.deepEqual(
      labels.slice(8, 16),
      LABELS,
      `${page} mobile nav order`
    );
    assert.ok(header.includes('>Sign In<'), `${page} Sign In`);
    assert.ok(
      header.includes('app.liaisonreply.com/auth/register'),
      `${page} register CTA target preserved`
    );
    assert.ok(
      header.includes('app.liaisonreply.com/auth/login'),
      `${page} login target preserved`
    );
  });
}

test('active state marks the current page where it is in the union', () => {
  const expected = new Map([
    ['index.html', 'Home'],
    ['pricing.html', 'Pricing'],
    ['support.html', 'Support'],
    ...scenarioPages.map((p) => [p, 'Guides']),
  ]);
  for (const [page, label] of expected) {
    const header = headerOf(page);
    const currents = [
      ...header.matchAll(
        /<a\b[^>]*aria-current="page"[^>]*>([\s\S]*?)<\/a>/gi
      ),
    ].map((m) => m[1].replace(/<[^>]+>/g, '').trim());
    // Both navs mark it: desktop row and mobile menu.
    assert.equal(currents.length, 2, `${page} should mark ${label} current in both navs`);
    assert.ok(
      currents.every((c) => c === label),
      `${page} aria-current should be ${label}, found ${currents}`
    );
  }
});

test('text logo mounts split Liaison white / Reply cyan #2dd4f0', () => {
  for (const page of ['index.html', path.join('calm', 'index.html')]) {
    const html = read(page);
    assert.ok(
      html.includes(
        '<span class="footer-brand-name">Liaison <span class="logo-reply">Reply</span></span>'
      ),
      `${page} footer logo split`
    );
    assert.ok(!html.includes('footer-brand-name">Liaison Reply<'));
  }
  for (const page of [
    'retention-schedule.html',
    'service-provider-disclosure.html',
  ]) {
    assert.ok(
      read(page).includes(
        '<p class="footer-brand">Liaison <span class="logo-reply">Reply</span></p>'
      ),
      `${page} footer logo split`
    );
  }
  assert.ok(read('site.css').includes('.footer-brand .logo-reply { color: #2dd4f0; }'));
  assert.ok(read('index.html').includes('#site-footer .logo-reply { color: #2dd4f0; }'));
  assert.ok(
    read(path.join('calm', 'index.html')).includes(
      '.footer-brand-name .logo-reply { color: #2dd4f0; }'
    )
  );
  // Deck slides and 500 credit line.
  const deck = read(path.join('deck', 'index.html'));
  assert.equal(
    (deck.match(/slide-footer">Liaison <span class="logo-reply">Reply<\/span>/g) || [])
      .length,
    11
  );
  assert.ok(deck.includes('--cyan: #2dd4f0'));
  assert.ok(
    read('500.html').includes('Liaison <span class="logo-reply">Reply</span> recovery guide')
  );
  // Redesign prototype: Reply exact cyan in both themes, dark chip in light.
  const proto = read('redesign-prototype.html');
  assert.ok(proto.includes('.rail-brand-title span { color: #2dd4f0; }'));
  assert.ok(proto.includes('.header-brand span { color: #2dd4f0; }'));
  assert.ok(proto.includes('html[data-theme="light"] .header-brand { background: #0B0F1E;'));
  // SVG logo assets carry exact canonical cyan, never the stale landing cyan.
  for (const asset of ['assets/liaison-logo.svg', 'assets/liaison-icon.svg']) {
    const svg = read(asset);
    assert.ok(svg.includes('#2dd4f0'), asset);
    assert.ok(!/#2ec5d8/i.test(svg), asset);
  }
});

test('unified header responsive CSS present in every style family', () => {
  assert.ok(read('tailwind.input.css').includes('header nav.u-nav'));
  assert.ok(read('output.css').includes('header nav.u-nav'));
  assert.ok(read('site.css').includes('.u-menu'));
  assert.ok(
    read(path.join('calm', 'index.html')).includes(
      '@media (min-width: 1200px) { .main-nav { display: flex; } }'
    )
  );
  for (const page of scenarioPages) {
    const html = read(page);
    assert.ok(html.includes('@media(min-width:1150px){.top-nav{display:flex}}'), page);
    assert.ok(html.includes('.brand b{color:#2dd4f0'), page);
    assert.ok(html.includes('<span>Liaison <b>Reply</b></span>'), page);
  }
});

const FOOTER_LINKS = [
  ['../privacy.html', 'Privacy'],
  ['../terms.html', 'Terms'],
  ['../cookies.html', 'Cookies'],
  ['../support.html', 'Support'],
  ['../pricing.html', 'Pricing'],
  ['../scenarios/', 'Scenario guides'],
  ['../delete-data.html', 'Delete Data'],
  ['../delete-account.html', 'Delete Account'],
];
const SOCIAL = [
  'https://www.facebook.com/LiaisonReply/',
  'https://www.instagram.com/liaison.reply',
  'https://x.com/LiaisonReply',
  'https://www.youtube.com/@LiaisonReply',
  'https://www.tiktok.com/@liaison.reply',
];

test('every scenario footer matches the homepage footer hierarchy', () => {
  const footers = new Set();
  for (const page of scenarioPages) {
    const match = read(page).match(/<footer class="site-footer">[\s\S]*?<\/footer>/);
    assert.ok(match, `${page} unified footer`);
    const footer = match[0];
    footers.add(footer);
    const order = [
      'footer-brand-name">Liaison <span class="logo-reply">Reply</span>',
      'Send what you mean. More clarity. Less guessing.',
      'AI reply feedback for hard texts.',
      '>Direct Contact<',
      'mailto:support@liaisonreply.com',
      'support@liaisonreply.com</a>',
      'Need a hand? A real person will reply.',
      '>Follow Us<',
      'class="footer-links"',
      '&copy; 2026 Liaison Reply. All rights reserved.',
      '>liaisonreply.com</a>',
    ];
    let at = -1;
    for (const marker of order) {
      const next = footer.indexOf(marker);
      assert.ok(next > at, `${page} footer order at ${marker}`);
      at = next;
    }
    for (const href of SOCIAL) {
      assert.ok(footer.includes(`href="${href}"`), `${page} social ${href}`);
    }
    for (const [href, label] of FOOTER_LINKS) {
      assert.ok(
        footer.includes(`<a href="${href}">${label}</a>`),
        `${page} footer link ${label}`
      );
    }
    assert.ok(footer.includes('src="../assets/liaison-icon-180.png"'), page);
  }
  assert.equal(footers.size, 1, 'scenario footers are identical');
});

// --- HOLD fix round: mutation gaps + census + pixel proof ---

test('support register CTA label is preserved exactly', () => {
  const header = headerOf('support.html');
  assert.ok(
    header.includes('data-auth-text="Start Free & Try a Reply"'),
    'support desktop CTA data-auth-text'
  );
  assert.ok(
    header.includes('>Start Free &amp; Try a Reply</a>'),
    'support desktop CTA visible label'
  );
  assert.ok(header.includes('>Draft Free</a>'), 'support mobile CTA label');
});

test('scenario mobile menu is displayable below the desktop breakpoint', () => {
  for (const page of scenarioPages) {
    const html = read(page);
    assert.ok(
      html.includes('.u-menu{position:relative;display:none}'),
      `${page} menu hidden only at desktop widths`
    );
    assert.ok(
      html.includes('@media(max-width:1149px){.u-menu{display:block}}'),
      `${page} menu shown below 1150px`
    );
    assert.ok(html.includes('<details class="u-menu">'), `${page} menu details`);
    assert.ok(
      html.includes('<summary aria-label="Open navigation menu">'),
      `${page} menu summary`
    );
  }
  // Utility family (retention/service) shares the same contract in site.css.
  const css = read('site.css');
  assert.ok(css.includes('.u-menu { position: relative; display: none; }'));
  assert.ok(css.includes('@media (max-width: 1149px) { .u-menu { display: block; } }'));
});

test('redirect stub census is 13 meta-refresh pages with no header', () => {
  const stubs = [
    'fb', 'fb-post', 'ig', 'jamie-fb', 'jamie-ig', 'jamie-tt', 'jamie-x',
    'jamie-yt', 'tt', 'x', 'x-post', 'yt', 'yt-post',
  ];
  assert.equal(stubs.length, 13);
  for (const dir of stubs) {
    const html = read(path.join(dir, 'index.html'));
    assert.ok(html.includes('http-equiv="refresh"'), `${dir} meta-refresh`);
    assert.ok(!/<header\b/i.test(html), `${dir} has no header/logo mount`);
  }
});

test('text logo mounts carry the forced-colors/print dark chip in every family', () => {
  const chip = (html, selectors, reply, label) => {
    assert.ok(
      html.includes('@media (forced-colors: active), print'),
      `${label} forced-colors/print media`
    );
    assert.ok(html.includes(`${selectors} {`), `${label} chip mount ${selectors}`);
    assert.ok(html.includes('background: #0B0F1E;'), `${label} navy chip ground`);
    assert.ok(html.includes('color: #ffffff;'), `${label} white Liaison`);
    assert.ok(
      html.includes('forced-color-adjust: none;'),
      `${label} forced-color opt-out`
    );
    assert.ok(
      html.includes(`${reply} { color: #2dd4f0; }`),
      `${label} exact cyan Reply`
    );
  };
  // Scenario header + footer, all 33.
  for (const page of scenarioPages) {
    chip(
      read(page),
      '.brand, .footer-brand',
      '.brand b, .footer-brand .logo-reply',
      page
    );
  }
  // Homepage footer (tailwind source + built output.css mirror).
  chip(
    read('tailwind.input.css'),
    '#site-footer a.footer-brand',
    '#site-footer a.footer-brand .logo-reply',
    'tailwind.input.css'
  );
  const output = read('output.css');
  assert.ok(output.includes('@media (forced-colors:active),print{'));
  assert.ok(
    output.includes(
      '#site-footer a.footer-brand{background:#0B0F1E;color:#fff;'
    )
  );
  assert.ok(output.includes('forced-color-adjust:none'));
  assert.ok(
    output.includes('#site-footer a.footer-brand .logo-reply{color:#2dd4f0}')
  );
  // Calm footer, retention/service footer (site.css), deck, 500, redesign.
  chip(read(path.join('calm', 'index.html')), '.footer-brand', '.footer-brand .logo-reply', 'calm');
  chip(read('site.css'), '.footer-brand', '.footer-brand .logo-reply', 'site.css');
  chip(
    read(path.join('deck', 'index.html')),
    '.logo, .slide-footer',
    '.logo .logo-reply, .slide-footer .logo-reply',
    'deck'
  );
  chip(read('500.html'), '.footer > span', '.footer .logo-reply', '500');
  chip(
    read('redesign-prototype.html'),
    '.rail-brand-title, .header-brand',
    '.rail-brand-title span, .header-brand span',
    'redesign'
  );
});

// Minimal PNG decoder (8-bit RGB/RGBA, no interlace) so pixel brand
// proof runs in CI with only the Node standard library.
const zlib = require('node:zlib');
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let off = 8;
  let width; let height; let colorType; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, 'PNG bit depth 8');
      colorType = data[9];
      assert.ok(colorType === 2 || colorType === 6, `PNG color type ${colorType}`);
      assert.equal(data[12], 0, 'PNG not interlaced');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const px = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = px.subarray(y * stride, (y + 1) * stride);
    const prev = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = v & 0xff;
    }
  }
  return { width, height, bpp, px };
}
function colorCounts(img, box) {
  const counts = new Map();
  const x0 = box ? box[0] : 0; const y0 = box ? box[1] : 0;
  const x1 = box ? box[2] : img.width; const y1 = box ? box[3] : img.height;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * img.width + x) * img.bpp;
      const key = `${img.px[i]},${img.px[i + 1]},${img.px[i + 2]}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}

test('og-image logo Reply is exact #2dd4f0, dominant in the logo crop', () => {
  const img = decodePng(fs.readFileSync(path.join(repoRoot, 'assets/og-image.png')));
  // Logo mount crop: icon + Liaison Reply, top-left.
  const counts = colorCounts(img, [50, 75, 300, 140]);
  const exact = counts.get('45,212,240') || 0;
  assert.ok(exact >= 400, `og exact #2dd4f0 pixels in logo crop: ${exact}`);
  assert.equal(counts.get('0,213,230') || 0, 0, 'old scaled cyan gone');
  const saturated = [...counts.entries()]
    .filter(([k]) => {
      const [r, g, b] = k.split(',').map(Number);
      return g > 120 && b > 120 && r < 80;
    })
    .sort((a, b) => b[1] - a[1]);
  assert.equal(saturated[0][0], '45,212,240', 'exact cyan is dominant saturated logo color');
});

test('favicon.ico mark is exact #2dd4f0 on a navy ground', () => {
  const ico = fs.readFileSync(path.join(repoRoot, 'favicon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type');
  const entries = ico.readUInt16LE(4);
  assert.ok(entries >= 1);
  let best = null;
  for (let e = 0; e < entries; e++) {
    const at = 6 + e * 16;
    const size = ico.readUInt32LE(at + 8);
    const offset = ico.readUInt32LE(at + 12);
    const img = decodePng(ico.subarray(offset, offset + size));
    if (!best || img.width > best.width) best = img;
  }
  const counts = colorCounts(best);
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  assert.equal(ranked[0][0], '16,24,38', 'navy #101826 ground is dominant');
  assert.equal(ranked[1][0], '45,212,240', 'exact #2dd4f0 mark is next');
  assert.ok(ranked[1][1] >= 200, `exact mark pixels: ${ranked[1][1]}`);
  assert.equal(counts.get('0,0,0') || 0, 0, 'no black ground');
  assert.equal(counts.get('0,237,230') || 0, 0, 'old scaled cyan gone');
});
