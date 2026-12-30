const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const activeFiles = [
  path.join(root, "index.html"),
  path.join(root, "pricing.html"),
  path.join(root, "docs", "faq.md"),
  ...fs.readdirSync(path.join(root, "scenarios"))
    .filter((name) => name.endsWith(".html"))
    .map((name) => path.join(root, "scenarios", name)),
];

function readActiveSource() {
  return activeFiles.map((file) => fs.readFileSync(file, "utf8")).join("\n");
}

test("active public copy never states the free credit number and never promises replenishment", () => {
  const source = readActiveSource();
  const withoutCorrection = source.replace(/credits do not automatically reset or replenish/gi, "");
  assert.doesNotMatch(withoutCorrection, /(?:credits?|generations?|free allowance|free tier)[^.\n]*(?:48\s*[- ]?hour|2\s*[- ]?day|daily|reloaded|replenished|replenish(?:es|ing)?|reset(?:s|ting)? automatically)\b/i);
  assert.doesNotMatch(source, /15 lifetime credits/i);
  assert.match(source, /verified referrals?[^.]*bonus credits/i);
  assert.match(source, /unlimited generations for normal use/i);
  assert.match(source, /fair-use protections/i);
});

test("demo persona controls are wired to deterministic behavior", () => {
  const source = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.doesNotMatch(source + fs.readFileSync(path.join(root, "site.js"), "utf8"), /demo-copy|landing_experiment_exposed|data-demo-copy/);
  assert.match(source, /data-dm-persona-row="diplomat"/);
  assert.match(source, /data-dm-persona-row="charmer"/);
  assert.match(source, /data-dm-persona-row="closer"/);
  assert.match(source, /data-dm-persona-row="cool-head"/);
  assert.match(source, /function setPersona\(id\)/);
  assert.match(source, /querySelectorAll\("\[data-dm-persona-row\]"\).*addEventListener/);
  assert.match(source, /personaStrategy/);
  assert.match(source, /landing_demo_persona_selected/);
  assert.match(source, /landing_demo_steering_selected/);
});

test("core public HTML pages contain zero em dashes (literal or HTML entity)", () => {
  const corePages = [
    "index.html",
    "pricing.html",
    "privacy.html",
    "terms.html",
    "support.html",
    "cookies.html",
    "delete-data.html",
    "delete-account.html",
  ];
  for (const page of corePages) {
    const content = fs.readFileSync(path.join(root, page), "utf8");
    assert.doesNotMatch(
      content,
      /\u2014|&mdash;|&#8212;|&#x2014;/i,
      `${page} must not contain any em dash character or HTML entity`
    );
  }
});

test("cookie banner copy is exact and Accept/Decline carry equal weight", () => {
  const exactBanner =
    "Cookies, your call. With your OK, analytics show us how people find " +
    "Liaison Reply, and if you create an account, this visit connects to it " +
    "so we can see what actually helps. Never your texts, screenshots, or " +
    "app threads. Decline and nothing connects.";
  const htmlFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".html")) htmlFiles.push(full);
    }
  };
  walk(root);
  let bannerPages = 0;
  for (const file of htmlFiles) {
    const content = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      content,
      /apply to this website\s+only/i,
      `${path.relative(root, file)} must not carry the old website-only sentence`
    );
    if (!content.includes("data-cookie-banner")) continue;
    bannerPages += 1;
    assert.ok(
      content.includes(exactBanner),
      `${path.relative(root, file)} banner must carry the exact approved copy`
    );
    const buttons = [
      ...content.matchAll(
        /<button[^>]*data-cookie-action="(accept-all|necessary-only)"[^>]*class="([^"]*)"[^>]*>([^<]*)<\/button>/g
      ),
    ];
    assert.equal(buttons.length, 2, `${path.relative(root, file)} banner buttons`);
    const byAction = Object.fromEntries(
      buttons.map((m) => [m[1], { classes: m[2], label: m[3].trim() }])
    );
    assert.equal(byAction["accept-all"].label, "Accept");
    assert.equal(byAction["necessary-only"].label, "Decline");
    assert.equal(
      byAction["accept-all"].classes,
      byAction["necessary-only"].classes,
      `${path.relative(root, file)} Accept and Decline must share identical classes`
    );
  }
  assert.equal(bannerPages, 38);
});

test("cookie detail pages name all three tools and the honest retention facts", () => {
  const cookies = fs.readFileSync(path.join(root, "cookies.html"), "utf8");
  for (const fact of [
    /Google Analytics 4/,
    /Microsoft Clarity/,
    /PostHog/,
    /anonymous per-page counts/,
    /No ID is stored/,
    /URLs are stripped/,
    /180 days/,
    /transport cookie/,
    /1 day/,
    /7 days/,
    /footer of any page/,
    /takes effect right away/,
  ]) {
    assert.match(cookies, fact);
  }
  const retention = fs.readFileSync(
    path.join(root, "retention-schedule.html"),
    "utf8"
  );
  assert.match(retention, /Google Analytics, Microsoft Clarity, and PostHog/);
  const privacy = fs.readFileSync(path.join(root, "privacy.html"), "utf8");
  assert.match(privacy, /Microsoft Clarity<\/strong>, and <strong[^>]*>PostHog<\/strong>/);
  assert.match(privacy, /anonymous per-page counts/);
});

test("calm variant: raw CTA hrefs carry no attribution, arm is page-declared only", () => {
  const calm = fs.readFileSync(path.join(root, "calm", "index.html"), "utf8");
  // B1: consent stripping cannot be defeated by raw HTML. Every href
  // and data-auth-path is a plain URL with no attribution params, so
  // a copied or no-script link carries nothing.
  for (const match of calm.matchAll(/(?:href|data-auth-path)="([^"]*)"/g)) {
    assert.doesNotMatch(
      match[1],
      /[?&](?:utm_|variant=|ref_id=|scenario|prefill|landing_distinct_id)/i,
      `calm raw link must carry no attribution: ${match[1]}`
    );
  }
  const registerHrefs = [...calm.matchAll(/href="(https:\/\/app\.liaisonreply\.com\/auth\/register[^"]*)"/g)];
  // Header Draft Free pill (homepage parity), hero, pricing Free,
  // pricing Pro monthly, pricing Pro yearly, final, and sticky.
  // No other register links: the preview card links to the proof
  // section, not to signup.
  assert.equal(registerHrefs.length, 7);
  for (const match of registerHrefs) {
    assert.equal(match[1], "https://app.liaisonreply.com/auth/register");
  }
  // Arm identity lives in data attributes for consent-gated script
  // decoration and storage, never in the URL.
  assert.match(calm, /data-page-attribution/);
  assert.match(calm, /data-variant="calm"/);
  assert.match(calm, /<meta name="robots" content="noindex,follow" \/>/);
  assert.doesNotMatch(calm, /\u2014|&mdash;|&#8212;|&#x2014;/i);
  // Proof disclosure: same aligned image in steps 1 and 3, draft and
  // intent cropped out, wording matches the capture.
  assert.match(calm, /same\s+aligned card image, reused/);
  assert.match(calm, /draft and the chosen intent are cropped out/);
  assert.match(calm, /two extra sentences/);
  assert.doesNotMatch(calm, /one added clause|added over-explaining clause/i);
  // Below-fold proof images are not preloaded or fetch-prioritized.
  assert.doesNotMatch(calm, /rel="preload" as="image"|fetchpriority/);
  // Final slogan is a heading, and the hero states the platform.
  assert.match(calm, /<h2 class="slogan" id="final-heading">Send what you mean\.<\/h2>/);
  assert.match(calm, /Free to start, no card, in your browser on phone or desktop\./);
});

test("calm variant: category, qualified price, proof cause, and trust in the open", () => {
  const calm = fs.readFileSync(path.join(root, "calm", "index.html"), "utf8");
  // Headline words are the approved treatment, unchanged. Parity
  // redesign splits the treatment only: first line bold sans,
  // "stop spiraling." serif italic accent, same words in order.
  assert.match(
    calm,
    /<h1><span class="h1-line">When a text feels loaded,<\/span> <span class="h1-accent">stop spiraling\.<\/span><\/h1>/,
  );
  // Homepage parity chrome: wordmark logo, full header nav, Sign In
  // plus Draft Free pill, and the labelled illustrative preview.
  assert.match(calm, /liaison-wordmark-dark\.png/);
  assert.match(calm, />Try Demo<\/a>/);
  assert.match(calm, />Why Not ChatGPT<\/a>/);
  assert.match(calm, /data-cta-surface="calm-topbar-primary"/);
  assert.match(calm, /Interactive preview/);
  assert.match(calm, /Illustrative preview\. Sample wording, not a real conversation\./);
  // Footer: Pomelli structure, verified socials, truthful privacy copy.
  assert.match(calm, />Direct Contact<\/h2>/);
  assert.match(calm, />Follow Us<\/h2>/);
  assert.match(calm, /mailto:support@liaisonreply\.com/);
  for (const url of [
    "https://www.facebook.com/LiaisonReply/",
    "https://www.instagram.com/liaison.reply",
    "https://x.com/LiaisonReply",
    "https://www.youtube.com/@LiaisonReply",
    "https://www.tiktok.com/@liaison.reply",
  ]) {
    assert.ok(calm.includes(`href="${url}"`), `footer social ${url}`);
  }
  assert.doesNotMatch(calm, /total privacy|completely private|100% private/i);
  assert.match(calm, /never stored afterward/);
  // Category eyebrow replaces the repeated brand name.
  assert.match(calm, /<p class="eyebrow">AI reply feedback for hard texts<\/p>/);
  // Subcopy checks the edit against chosen intent, not the other person.
  assert.match(calm, /checks your edit against the intent you chose/);
  assert.doesNotMatch(calm, /shows how your reply is landing/);
  // Qualified price in hero, FAQ, and final. No bare unlimited, no
  // free credit number, no Play Store link.
  const priceLines = calm.match(
    /Pro is \$7\.99\/mo or \$79\.99\/yr,? (?:for )?unlimited generations for normal use, subject to fair-use protections\./g,
  );
  assert.ok(priceLines && priceLines.length >= 2, "full qualified price in FAQ and final");
  assert.match(
    calm,
    /Pro \$7\.99\/mo or \$79\.99\/yr, unlimited generations for normal use, fair-use protections apply\./,
    "hero price carries the fair-use qualifier",
  );
  assert.doesNotMatch(calm, /unlimited(?!\s+generations for normal use)/i);
  assert.doesNotMatch(calm, /\b15\s+(?:lifetime\s+)?credits?\b/i);
  assert.doesNotMatch(calm, /play\.google\.com|Google Play/i);
  // Hero trust line and proof hint sit with the CTA.
  assert.match(calm, /Never sends for you\. No keyboard or inbox access\./);
  assert.match(calm, /See the label flip first/);
  // Proof: disclosure above the grid, honest lede, visible cause
  // labelled illustrative, never passed off as the captured draft.
  assert.match(calm, /Same reply, before and after one edit\./);
  assert.doesNotMatch(calm, /three moments/);
  const disclosureAt = calm.indexOf('class="proof-disclosure"');
  const causeAt = calm.indexOf('class="proof-cause"');
  const gridAt = calm.indexOf('class="proof-grid"');
  assert.ok(disclosureAt > -1 && disclosureAt < gridAt, "disclosure above grid");
  assert.ok(causeAt > -1 && causeAt < gridAt, "cause above grid");
  // The excerpt leads with its illustrative status: heading first,
  // then a label above the first quote, and the captured draft is
  // cropped out of the captures below the excerpt, not above it.
  assert.match(calm, /<h3>Illustrative example of the kind of edit<\/h3>/);
  const excerptLabelAt = calm.indexOf(
    "Illustrative example, not the captured draft"
  );
  const firstQuoteAt = calm.indexOf("Short version");
  assert.ok(
    excerptLabelAt > -1 && excerptLabelAt < firstQuoteAt,
    "illustrative label above first quote"
  );
  assert.match(calm, /cropped out of the captures below/);
  assert.doesNotMatch(calm, /cropped out\s+above/);
  // One short disclosure, above the grid only. No duplicated
  // disclosure below the grid delaying the cards.
  assert.equal((calm.match(/Real app captures/g) || []).length, 1);
  assert.doesNotMatch(calm, /class="proof-note"/);
  // Proof link and cookie Settings link keep 44px or taller targets
  // in every mode, including the short-viewport banner, and the
  // banner background is fully opaque.
  assert.match(calm, /\.see-proof \{\s*color: var\(--cyan\); font-weight: 700;\s*padding: 14px 4px; margin: -14px -4px;\s*\}/);
  assert.match(calm, /\.cookie-in p a \{\s*min-height: 44px; padding: 0 6px; margin: -16px -6px;\s*\}/);
  assert.doesNotMatch(calm, /\.cookie-in p a \{\s*min-height: 0/);
  assert.match(calm, /\.cookie-bar-fixed \{[^}]*background: #18243a;/);
  assert.doesNotMatch(calm, /rgba\(24, 36, 58, 0\./);
  // How it works carries the intent step and screenshot disclosure
  // matching arm A wording.
  assert.match(calm, /Choose your intent/);
  assert.match(
    calm,
    /Screenshots are read to draft your options and are never stored afterward\./,
  );
  assert.match(calm, /The AI drafts Safe, Warm, and Direct reply options/);
  assert.match(calm, /How does the AI use what I share\?/);
  // Sign-in path and register-wall disclosure.
  assert.match(calm, /href="https:\/\/app\.liaisonreply\.com\/auth\/login"/);
  assert.match(calm, /data-cta-surface="calm-topbar-signin"/);
  assert.match(calm, /You create a free account first/);
  // Device story is consistent: browser on phone and desktop.
  assert.match(calm, /in your browser on phone or desktop/);
  assert.doesNotMatch(calm, /before it leaves your phone/);
  // Sticky CTA is gated until the hero CTA scrolls out.
  assert.match(calm, /sticky-gated/);
  assert.match(calm, /IntersectionObserver/);
  assert.match(calm, /data-cta-surface="calm-hero"/);
  // Sitemap still excludes the experiment page.
  const sitemap = fs.readFileSync(path.join(root, "sitemap.xml"), "utf8");
  assert.doesNotMatch(sitemap, /calm/);
});

test("calm preview: every scenario carries its own incoming, replies, drift edit, and flip cause", () => {
  const calm = fs.readFileSync(path.join(root, "calm", "index.html"), "utf8");
  const scriptAt = calm.indexOf("// Interactive preview card.");
  assert.ok(scriptAt > -1, "preview script present");
  const script = calm.slice(scriptAt, calm.indexOf("</script>", scriptAt));
  // The old one-size drift line must not drive the preview. It may
  // still appear once in the labelled proof example below, which is
  // tied to the real captures, so scope this check to the script.
  assert.doesNotMatch(script, /not trying to be difficult/);
  assert.doesNotMatch(script, /var driftLine/);
  assert.match(script, /state\.drift \? data\.drift : ""/);
  assert.match(script, /added\.textContent = data\.drift;/);
  assert.match(script, /state\.drift \? data\.driftHeadline : data\.aligned/);
  const scenariosOnly = script.slice(0, script.indexOf("var labels = {"));
  const fields = (name) =>
    [...scenariosOnly.matchAll(new RegExp(`^\\s+${name}: "([^"]+)",?$`, "gm"))].map((m) => m[1]);
  for (const name of ["context", "tone", "incoming", "aligned", "drift", "driftHeadline"]) {
    const values = fields(name);
    assert.equal(values.length, 4, `${name} defined once per scenario`);
    assert.equal(new Set(values).size, 4, `${name} differs across all four scenarios`);
  }
  for (const name of ["safe", "warm", "direct"]) {
    const values = fields(name);
    assert.equal(values.length, 4, `${name} reply defined once per scenario`);
    assert.equal(new Set(values).size, 4, `${name} reply differs across all four scenarios`);
  }
  // Each scenario is a specific, recognizable moment, not a template.
  for (const marker of [
    /cover Saturday/,
    /three texts in a row/,
    /Christmas at ours/,
    /extra revisions too and just keep it at the original price/,
    /pulling my weight/,
    /wasn\\u2019t trying to be clingy/,
    /Please don\\u2019t be mad/,
    /seem greedy/,
  ]) {
    assert.match(script, marker);
  }
  // Static first paint matches the boss scenario the script renders.
  assert.match(calm, /data-calm-incoming>&ldquo;Hey, can you cover Saturday\?/);
  assert.match(calm, /data-calm-tone>Tone: Last minute &middot; Saturday shift</);
});

test("full-page parity: calm carries every homepage section, footer symmetric both arms", () => {
  const calm = fs.readFileSync(path.join(root, "calm", "index.html"), "utf8");
  const home = fs.readFileSync(path.join(root, "index.html"), "utf8");
  // Every homepage content section has a calm counterpart.
  for (const id of ["proof", "scenarios", "how", "why", "personas", "trust", "plans", "faq"]) {
    assert.match(calm, new RegExp(`<section id="${id}"`), `calm section #${id}`);
  }
  for (const persona of ["The Diplomat", "The Charmer", "The Closer", "The Cool Head"]) {
    assert.ok(calm.includes(persona), `calm persona ${persona}`);
  }
  // Persona replies are distinct per persona, never one template line.
  const replies = [...calm.matchAll(/reply: "(\\u201c[^"]+)"/g)].map((m) => m[1]);
  assert.equal(replies.length, 4, "four persona replies");
  assert.equal(new Set(replies).size, 4, "persona replies differ");
  // Pricing cards: qualified price, billing intervals, calm surfaces.
  assert.match(calm, /data-cta-surface="calm-pricing-free"/);
  assert.match(calm, /data-cta-surface="calm-pricing-monthly"/);
  assert.match(calm, /data-cta-surface="calm-pricing-yearly"/);
  assert.match(calm, /Start Pro Monthly \(\$7\.99\/mo\)/);
  assert.match(calm, /Start Pro Yearly \(\$79\.99\/yr\)/);
  // Trust truthfulness on the new cards.
  assert.match(calm, /Screenshots are read, never stored\./);
  assert.match(calm, /Zero keyboard access\. Zero auto-send\./);
  assert.doesNotMatch(calm, /total privacy|completely private|100% private/i);
  // Pomelli footer on BOTH arms so the experiment is not contaminated
  // by a footer difference: same headings, support copy, legal set.
  for (const [name, page] of [["home", home], ["calm", calm]]) {
    assert.match(page, />Direct Contact<\/h2>/, `${name} footer contact`);
    assert.match(page, />Follow Us<\/h2>/, `${name} footer follow`);
    assert.match(page, /Send what you mean\. More clarity\. Less guessing\./, `${name} footer slogan`);
    assert.match(page, /Need a hand\? A real person will reply\./, `${name} footer contact note`);
    for (const label of ["Privacy", "Terms", "Cookies", "Support", "Pricing", "Scenario guides", "Delete Data", "Delete Account"]) {
      assert.ok(page.includes(`>${label}</a>`), `${name} footer link ${label}`);
    }
    for (const url of [
      "https://www.facebook.com/LiaisonReply/",
      "https://www.instagram.com/liaison.reply",
      "https://x.com/LiaisonReply",
      "https://www.youtube.com/@LiaisonReply",
      "https://www.tiktok.com/@liaison.reply",
    ]) {
      assert.ok(page.includes(`href="${url}"`), `${name} footer social ${url}`);
    }
  }
  // Homepage keeps its updates form inside the new footer.
  assert.match(home, /id="updates-form"/);
  assert.match(home, /id="updates-email"/);
});

test("dictation disclosure names the speech recognition provider", () => {
  const privacy = fs.readFileSync(path.join(root, "privacy.html"), "utf8");
  const disclosure = fs.readFileSync(
    path.join(root, "service-provider-disclosure.html"),
    "utf8"
  );
  assert.match(privacy, /Updated December 21, 2026/);
  assert.ok(privacy.includes("If you dictate by voice, your device's speech recognition service turns your voice into text. Depending on your device and settings, that service may send your voice over the internet to its provider, which handles it under its own privacy policy. Liaison Reply does not save your audio. The words it produces are treated like text you typed and are sent to build your drafts."));
  assert.match(privacy, /Your device speech recognition provider, if you dictate by voice/);
  assert.match(disclosure, /December 21, 2026/);
  assert.match(disclosure, /Speech recognition/);
  assert.match(disclosure, /may send your voice over the internet to its provider/);
  assert.match(disclosure, /<h2>Your device speech recognition provider<\/h2>/);
  assert.match(disclosure, /if your device sends it to the provider for recognition/);
  assert.match(disclosure, /Liaison Reply does not save your audio/);
  assert.doesNotMatch(privacy + disclosure, /does not save the audio recording/);
});

test("policy scope names Android app and retention covers dictation audio", () => {
  const privacy = fs.readFileSync(path.join(root, "privacy.html"), "utf8");
  const disclosure = fs.readFileSync(path.join(root, "service-provider-disclosure.html"), "utf8");
  const retention = fs.readFileSync(path.join(root, "retention-schedule.html"), "utf8");
  const hero = privacy.slice(0, privacy.indexOf('id="scope"'));
  const section1 = privacy.slice(privacy.indexOf('id="scope"'), privacy.indexOf('id="legal-bases"'));
  assert.ok(hero.includes('This policy covers <strong class="text-midnight-text">liaisonreply.com</strong>, <strong class="text-midnight-text">app.liaisonreply.com</strong>, and the <strong class="text-midnight-text">Liaison Reply Android app</strong>.'));
  assert.match(section1, /covers liaisonreply\.com, app\.liaisonreply\.com, and the Liaison Reply Android app/);
  assert.ok(privacy.includes("Liaison Reply does not save your audio, so we have no audio recording to keep or delete."));
  assert.match(disclosure, /covers liaisonreply\.com, app\.liaisonreply\.com, and the\s+Liaison Reply Android app, the same services as the Privacy Policy/);
  assert.match(retention, /covers liaisonreply\.com, app\.liaisonreply\.com, and the Liaison Reply Android app/);
  assert.match(retention, /Last updated<\/span>\s*<p>December 21, 2026\.<\/p>/);
  const cardStart = retention.indexOf("Voice dictation audio and words");
  const card = retention.slice(cardStart, retention.indexOf("</article>", cardStart));
  assert.ok(card.includes("Liaison Reply does not save your audio."));
  assert.ok(card.includes("handles it under its own privacy policy"));
  assert.ok(card.includes("We keep no audio recording."));
  assert.ok(card.includes("treated like text you typed"));
  assert.ok(card.includes("same rule as conversation threads, messages, and drafts above"));
});

test("scenario wordmark Reply is brand cyan, never green teal", () => {
  const dir = path.join(root, "scenarios");
  const pages = fs.readdirSync(dir).filter((name) => name.endsWith(".html"));
  assert.equal(pages.length, 33);
  for (const page of pages) {
    const content = fs.readFileSync(path.join(dir, page), "utf8");
    assert.match(content, /\.brand b\{color:#2dd4f0;font-weight:800\}/, `${page} Reply must be brand cyan #2dd4f0`);
    assert.doesNotMatch(content, /\.brand b\{color:var\(--teal\)/, `${page} Reply must not use green --teal`);
  }
});
