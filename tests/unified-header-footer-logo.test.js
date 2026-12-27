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
    assert.ok(currents.length >= 1, `${page} should mark ${label} current`);
    assert.ok(
      currents.every((c) => c === label),
      `${page} aria-current should be ${label}, found ${currents}`
    );
  }
});

test('text logo mounts split Liaison white / Reply cyan #2ec5d8', () => {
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
  assert.ok(read('site.css').includes('.footer-brand .logo-reply { color: #2ec5d8; }'));
  assert.ok(read('index.html').includes('#site-footer .logo-reply { color: #2ec5d8; }'));
  assert.ok(
    read(path.join('calm', 'index.html')).includes(
      '.footer-brand-name .logo-reply { color: #2ec5d8; }'
    )
  );
  // Deck slides and 500 credit line.
  const deck = read(path.join('deck', 'index.html'));
  assert.equal(
    (deck.match(/slide-footer">Liaison <span class="logo-reply">Reply<\/span>/g) || [])
      .length,
    11
  );
  assert.ok(deck.includes('--cyan: #2ec5d8'));
  assert.ok(
    read('500.html').includes('Liaison <span class="logo-reply">Reply</span> recovery guide')
  );
  // Redesign prototype: Reply exact cyan in both themes, dark chip in light.
  const proto = read('redesign-prototype.html');
  assert.ok(proto.includes('.rail-brand-title span { color: #2ec5d8; }'));
  assert.ok(proto.includes('.header-brand span { color: #2ec5d8; }'));
  assert.ok(proto.includes('html[data-theme="light"] .header-brand { background: #0B0F1E;'));
  // SVG logo assets carry exact cyan, never the old raster cyan.
  for (const asset of ['assets/liaison-logo.svg', 'assets/liaison-icon.svg']) {
    const svg = read(asset);
    assert.ok(svg.includes('#2ec5d8'), asset);
    assert.ok(!/#2dd4f0/i.test(svg), asset);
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
    assert.ok(html.includes('.brand b{color:#2ec5d8'), page);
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
      'Say what you mean. More clarity. Less guessing.',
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
