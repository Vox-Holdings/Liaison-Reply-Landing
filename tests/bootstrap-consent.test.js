const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");

function filesWithExtension(extension, dir = repoRoot) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesWithExtension(extension, full));
    else if (entry.name.endsWith(extension)) out.push(full);
  }
  return out;
}

function consentValue(continuity, consentEpoch = "epoch-1") {
  return JSON.stringify({
    necessary: true,
    continuity,
    consentEpoch,
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
}

// Strips JS comments while preserving string literals, so a comment
// mentioning a bootstrap or tracker can never satisfy or trigger a
// census rule. Only real code counts.
function stripJsComments(code) {
  let out = "";
  let state = "code";
  for (let i = 0; i < code.length; i += 1) {
    const char = code[i];
    const next = code[i + 1] || "";
    if (state === "code") {
      if (char === "/" && next === "/") {
        state = "line-comment";
        i += 1;
      } else if (char === "/" && next === "*") {
        state = "block-comment";
        i += 1;
      } else if (char === '"' || char === "'" || char === "`") {
        state = char;
        out += char;
      } else {
        out += char;
      }
    } else if (state === "line-comment") {
      if (char === "\n") {
        state = "code";
        out += char;
      }
    } else if (state === "block-comment") {
      if (char === "*" && next === "/") {
        state = "code";
        i += 1;
      }
    } else {
      out += char;
      if (char === "\\") {
        out += next;
        i += 1;
      } else if (char === state) {
        state = "code";
      }
    }
  }
  return out;
}

// Parses real script elements in document order after stripping HTML
// comments: a comment marker is not a script and cannot satisfy the
// bootstrap requirement.
function scriptElements(html) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const scripts = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(withoutComments)) !== null) {
    // Quoted, single quoted, and unquoted src attributes all count:
    // an unquoted tracker src is still a tracker surface, and an
    // unquoted src on a script with bootstrap-like content still
    // disqualifies it as an inline bootstrap.
    const srcMatch = match[1].match(
      /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i,
    );
    scripts.push({
      index: match.index,
      src: srcMatch ? srcMatch[1] || srcMatch[2] || srcMatch[3] : null,
      content: match[2],
    });
  }
  return { withoutComments, scripts };
}

const TRACKER_SRC_PATTERNS = [
  /googletagmanager\.com/i,
  /google-analytics\.com/i,
  /clarity\.ms/i,
  /posthog/i,
  /landing-posthog\.js/i,
  /(^|\/)site\.js/i,
  /vercel.*(analytics|speed-insights)/i,
  /connect\.facebook\.net/i,
  /analytics\.tiktok\.com/i,
  /static\.hotjar\.com/i,
  /cdn\.segment\.com/i,
  /cdn\.mxpnl\.com/i,
  /plausible\.io/i,
  /usefathom\.com/i,
];

const TRACKER_INLINE_PATTERNS = [
  /googletagmanager\.com/i,
  /google-analytics\.com/i,
  /clarity\.ms/i,
  /\bgtag\s*\(\s*["']/,
  /window\.clarity\b/,
  /us\.i\.posthog\.com/i,
  /liaisonPostHogCapture/,
];

function isBootstrapScript(script) {
  if (script.src) return false;
  const code = stripJsComments(script.content);
  return (
    code.includes("function readLiaisonConsent(") &&
    code.includes("document.cookie") &&
    (code.includes('gtag("consent", "default"') ||
      code.includes("__liaisonClarityConsent"))
  );
}

function analyzeHtml(html) {
  const { withoutComments, scripts } = scriptElements(html);
  const bootstraps = scripts.filter(isBootstrapScript);
  const bootstrapIndex = bootstraps.length ? bootstraps[0].index : -1;
  let trackerIndex = -1;
  let trackerSurface = null;
  for (const script of scripts) {
    if (isBootstrapScript(script)) continue;
    const isTracker = script.src
      ? TRACKER_SRC_PATTERNS.some((pattern) => pattern.test(script.src))
      : TRACKER_INLINE_PATTERNS.some((pattern) =>
          pattern.test(stripJsComments(script.content)),
        );
    if (isTracker && (trackerIndex === -1 || script.index < trackerIndex)) {
      trackerIndex = script.index;
      trackerSurface = script.src || "inline tracker script";
    }
  }
  // Noscript GTM iframes and tracking pixels are tracker surfaces too.
  const resourcePattern =
    /<(?:iframe|img)\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
  let resource;
  while ((resource = resourcePattern.exec(withoutComments)) !== null) {
    const resourceSrc = resource[1] || resource[2] || resource[3];
    if (
      TRACKER_SRC_PATTERNS.some((pattern) => pattern.test(resourceSrc)) &&
      (trackerIndex === -1 || resource.index < trackerIndex)
    ) {
      trackerIndex = resource.index;
      trackerSurface = resourceSrc;
    }
  }
  return {
    bootstraps,
    bootstrapIndex,
    trackerIndex,
    trackerSurface,
    scripts,
  };
}

function censusViolations(html) {
  const analysis = analyzeHtml(html);
  const violations = [];
  // Round 9 census: a bootstrap alone is not enough. Any page
  // that mentions GTM must load it only through the consent
  // gated loader with the early gtag wrapper installed first,
  // and the noscript GTM iframe is forbidden everywhere because
  // it cannot read consent. This catches a page whose bootstrap
  // exists but whose container loads unconditionally.
  const code = stripJsComments(html.replace(/<!--[\s\S]*?-->/g, ""));
  if (/googletagmanager\.com\/ns\.html/i.test(code)) {
    violations.push("noscript GTM iframe cannot read consent");
  }
  if (/googletagmanager\.com\/gtm\.js/i.test(code)) {
    if (!code.includes("__liaisonLoadGtm = function")) {
      violations.push("GTM loads without the consent gated loader");
    }
    if (!code.includes("__liaisonEarlyGtagWrapped")) {
      violations.push("GTM page without the early gtag wrapper");
    }
    if (
      code.indexOf("__liaisonEarlyGtagWrapped") >
      code.indexOf("__liaisonLoadGtm = function")
    ) {
      violations.push("early gtag wrapper after the GTM loader");
    }
    const loaderAt = code.indexOf("__liaisonLoadGtm = function");
    const gtmAt = code.search(/googletagmanager\.com\/gtm\.js/i);
    if (loaderAt !== -1 && gtmAt !== -1 && gtmAt < loaderAt) {
      violations.push("GTM script URL before the consent gated loader");
    }
  }
  if (/\bgtag\s*\(\s*["']event["']/.test(code) &&
      !code.includes("__liaisonEarlyGtagWrapped")) {
    violations.push("raw gtag event without the early gtag wrapper");
  }
  if (analysis.trackerIndex !== -1) {
    if (analysis.bootstrapIndex === -1) {
      violations.push(
        `tracker surface ${analysis.trackerSurface} without consent bootstrap`,
      );
    } else if (analysis.bootstrapIndex > analysis.trackerIndex) {
      violations.push(
        `consent bootstrap after tracker surface ${analysis.trackerSurface}`,
      );
    }
  }
  return violations;
}

// Runs one inline head bootstrap script in a stub browser.
// localStorage carries a stale granted mirror in every scenario: it
// must never influence the outcome.
function runBootstrapScript(scriptContent, { cookie = "", windowVariants = {} } = {}) {
  const clarityCalls = [];
  const inserted = [];
  const cookieSets = [];
  let cookiePairs = [];
  for (const pair of cookie.split(";")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) cookiePairs.push([trimmed.slice(0, eq), trimmed.slice(eq + 1)]);
  }
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    document: {
      get cookie() {
        return cookiePairs
          .map(([name, value]) => `${name}=${value}`)
          .join("; ");
      },
      set cookie(value) {
        cookieSets.push(value);
        const pair = value.split(";")[0].trim();
        const eq = pair.indexOf("=");
        if (eq <= 0) return;
        const name = pair.slice(0, eq);
        const cookieVal = pair.slice(eq + 1);
        cookiePairs = cookiePairs.filter(([key]) => key !== name);
        if (cookieVal && !/expires=Thu, 01 Jan 1970/i.test(value)) {
          cookiePairs.push([name, cookieVal]);
        }
      },
      querySelector: () => null,
      createElement: () => ({}),
      getElementsByTagName: () => [
        {
          parentNode: {
            insertBefore: (node) => inserted.push(node),
          },
        },
      ],
    },
    localStorage: {
      getItem: () => consentValue(true, "stale-epoch"),
      setItem: () => {},
      removeItem: () => {},
    },
  };
  Object.assign(sandbox, windowVariants);
  sandbox.window = sandbox;
  vm.runInNewContext(scriptContent, sandbox);
  if (typeof sandbox.clarity === "function" && sandbox.clarity.q) {
    for (const args of sandbox.clarity.q) clarityCalls.push([...args]);
  }
  return { sandbox, clarityCalls, inserted, cookieSets };
}

function runBootstrap({ cookie = "" } = {}) {
  const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  const bootstrap = analyzeHtml(html).bootstraps[0];
  assert.ok(bootstrap, "head bootstrap script present");
  return runBootstrapScript(bootstrap.content, { cookie });
}

function urlPassthroughValues(sandbox) {
  // JSON round trip: dataLayer arrays come from the vm realm and
  // deepStrictEqual rejects cross-realm arrays.
  return JSON.parse(
    JSON.stringify(
      (sandbox.dataLayer || [])
        .map((args) => [...args])
        .filter((args) => args[0] === "set" && args[1] === "url_passthrough")
        .map((args) => args[2]),
    ),
  );
}

function gaStates(sandbox) {
  return (sandbox.dataLayer || [])
    .map((args) => [...args])
    .filter((args) => args[0] === "consent")
    .map((args) => [args[1], args[2].analytics_storage]);
}

test("census: tracker surfaces incl external scripts and PostHog sender need bootstrap first", () => {
  const files = filesWithExtension(".html");
  assert.ok(files.length > 0, "census found HTML files");
  let bootstraps = 0;
  let trackerPages = 0;
  let senderPages = 0;
  for (const file of files) {
    const html = fs.readFileSync(file, "utf8");
    const relative = path.relative(repoRoot, file);
    const analysis = analyzeHtml(html);
    bootstraps += analysis.bootstraps.length;
    if (analysis.trackerIndex !== -1) trackerPages += 1;
    if (
      analysis.scripts.some(
        (script) => script.src && /landing-posthog\.js/i.test(script.src),
      )
    ) {
      senderPages += 1;
    }
    assert.deepEqual(
      censusViolations(html),
      [],
      `${relative} tracker census`,
    );
    for (const bootstrap of analysis.bootstraps) {
      const bootstrapCode = stripJsComments(bootstrap.content);
      // The consent decision is cookie only: no stored consent
      // mirror read. The one localStorage read allowed is the
      // cleared tombstone, which can only strip, never grant.
      assert.equal(
        /localStorage[^;]*liaison_cookie_consent/.test(bootstrapCode),
        false,
        `${relative} bootstrap must not read a consent mirror`,
      );
      for (const match of bootstrapCode.matchAll(/localStorage\.getItem\(([^)]*)\)/g)) {
        assert.match(
          match[1],
          /liaison_attribution_cleared/,
          `${relative} bootstrap localStorage read is tombstone only`,
        );
      }
    }
  }
  console.log(
    `census info: ${files.length} HTML files, ${trackerPages} tracker pages, ${senderPages} PostHog sender pages, ${bootstraps} consent bootstraps`,
  );
  assert.ok(trackerPages > 0, "census found tracker pages to check");
  assert.ok(senderPages > 0, "census found PostHog sender pages to check");
  // All 45 bootstraps at this head (44 GA plus Clarity-only 500.html)
  // are in census scope; adding a correctly bootstrapped page grows
  // the count, removing one fails here.
  assert.ok(bootstraps >= 45, `census found ${bootstraps} bootstraps, want at least 45`);
});

test("census: external repo scripts with tracker surfaces are consent gated", () => {
  const jsFiles = filesWithExtension(".js").filter(
    (file) => !file.includes(`${path.sep}tests${path.sep}`),
  );
  let trackerScripts = 0;
  for (const file of jsFiles) {
    const code = stripJsComments(fs.readFileSync(file, "utf8"));
    const isTracker = TRACKER_INLINE_PATTERNS.some((pattern) =>
      pattern.test(code),
    );
    if (!isTracker) continue;
    trackerScripts += 1;
    assert.match(
      code,
      /readConsent|hasContinuityConsent|allowsContinuityCookies/,
      `${path.relative(repoRoot, file)} sends tracker events without a consent gate`,
    );
  }
  assert.ok(trackerScripts > 0, "census found external tracker scripts");
});

test("census: comment marker cannot satisfy the bootstrap requirement", () => {
  const commentOnly = [
    "<html><head>",
    "<!-- Consent Mode v2 & Consent-Gated Clarity readLiaisonConsent -->",
    '<script src="https://www.googletagmanager.com/gtm.js?id=GTM-TEST"></script>',
    "</head></html>",
  ].join("\n");
  assert.ok(censusViolations(commentOnly).length >= 1);
  const commentInScript = [
    "<html><head><script>",
    "// function readLiaisonConsent() { return document.cookie; }",
    '// gtag("consent", "default", {}) __liaisonClarityConsent',
    "</script>",
    '<script src="./landing-posthog.js"></script>',
    "</head></html>",
  ].join("\n");
  assert.ok(censusViolations(commentInScript).length >= 1);
  const bootstrapAfterTracker = [
    "<html><head>",
    '<script src="./landing-posthog.js"></script>',
    "<script>function readLiaisonConsent() { return document.cookie; }",
    'gtag("consent", "default", {});</script>',
    "</head></html>",
  ].join("\n");
  assert.ok(censusViolations(bootstrapAfterTracker).length >= 1);
});

test("census: unquoted src attributes are tracker surfaces too", () => {
  for (const html of [
    "<html><head><script src=https://www.googletagmanager.com/gtm.js?id=GTM-TEST></script></head></html>",
    "<html><head><script src=./landing-posthog.js></script></head></html>",
    "<html><head><script src='./site.js'></script></head></html>",
    "<html><body><iframe src=https://www.googletagmanager.com/ns.html?id=GTM-TEST></iframe></body></html>",
    "<html><body><img src=https://www.google-analytics.com/collect?v=1></body></html>",
    // Bootstrap-like content in a script with an unquoted src is not
    // an inline bootstrap and cannot satisfy the requirement.
    [
      "<html><head><script src=./bootstrap.js>",
      "function readLiaisonConsent() { return document.cookie; }",
      'gtag("consent", "default", {});</script>',
      '<script src="./landing-posthog.js"></script>',
      "</head></html>",
    ].join("\n"),
  ]) {
    assert.ok(censusViolations(html).length >= 1, html);
  }
});

test("every bootstrap executes: declined and absent load nothing, granted loads", () => {
  let executed = 0;
  let gaBootstraps = 0;
  for (const file of filesWithExtension(".html")) {
    const html = fs.readFileSync(file, "utf8");
    const relative = path.relative(repoRoot, file);
    for (const bootstrap of analyzeHtml(html).bootstraps) {
      executed += 1;
      const declined = runBootstrapScript(bootstrap.content, {
        cookie: `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-2"))}`,
      });
      assert.equal(declined.sandbox.__liaisonClarityConsent, false, relative);
      assert.equal(declined.inserted.length, 0, relative);
      assert.ok(
        gaStates(declined.sandbox).every(([, state]) => state === "denied"),
        `${relative} GA denied on decline`,
      );
      // url_passthrough false unless granted, in every bootstrap.
      // The Clarity-only 500.html bootstrap has no GA and sets none;
      // every GA bootstrap sets exactly false here.
      const declinedPassthrough = urlPassthroughValues(declined.sandbox);
      assert.ok(
        declinedPassthrough.every((value) => value === false),
        `${relative} url_passthrough false on decline: ${declinedPassthrough}`,
      );
      assert.equal(
        declined.sandbox.__liaisonUrlPassthrough,
        declinedPassthrough.length ? false : undefined,
        `${relative} passthrough state on decline`,
      );
      const absent = runBootstrapScript(bootstrap.content, { cookie: "" });
      assert.equal(absent.sandbox.__liaisonClarityConsent, false, relative);
      assert.equal(absent.inserted.length, 0, relative);
      const absentPassthrough = urlPassthroughValues(absent.sandbox);
      assert.ok(
        absentPassthrough.every((value) => value === false),
        `${relative} url_passthrough false when absent: ${absentPassthrough}`,
      );
      assert.equal(
        absentPassthrough.length,
        declinedPassthrough.length,
        `${relative} passthrough set in both non-consenting states`,
      );
      const granted = runBootstrapScript(bootstrap.content, {
        cookie: `liaison_cookie_consent=${encodeURIComponent(consentValue(true))}`,
      });
      assert.equal(granted.sandbox.__liaisonClarityConsent, true, relative);
      assert.equal(granted.inserted.length, 1, relative);
      const grantedPassthrough = urlPassthroughValues(granted.sandbox);
      assert.ok(
        grantedPassthrough.every((value) => value === true),
        `${relative} url_passthrough true only when granted: ${grantedPassthrough}`,
      );
      assert.equal(
        grantedPassthrough.length,
        declinedPassthrough.length,
        `${relative} passthrough dynamic per consent, same set count`,
      );
      if (grantedPassthrough.length > 0) gaBootstraps += 1;
      const states = gaStates(granted.sandbox);
      if (states.length > 0) {
        assert.deepEqual(
          JSON.parse(JSON.stringify(states[states.length - 1])),
          ["update", "granted"],
          `${relative} GA granted update`,
        );
      }
    }
  }
  console.log(
    `bootstrap execution info: ${executed} bootstraps executed, ${gaBootstraps} GA bootstraps with dynamic url_passthrough`,
  );
  // All 45 bootstraps execute: 44 GA bootstraps set url_passthrough
  // dynamically and the Clarity-only 500.html bootstrap sets none.
  assert.ok(executed >= 45, `executed ${executed} bootstraps, want at least 45`);
  assert.ok(gaBootstraps >= 44, `GA bootstraps ${gaBootstraps}, want at least 44`);
});

test("stale granted mirror with declined cookie: GA denied, Clarity off, nothing loaded", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-2"))}`;
  const { sandbox, inserted } = runBootstrap({ cookie });
  assert.deepEqual(JSON.parse(JSON.stringify(gaStates(sandbox))), [
    ["default", "denied"],
    ["update", "denied"],
  ]);
  assert.equal(sandbox.__liaisonClarityConsent, false);
  assert.equal(sandbox.__liaisonClarityLoaded, undefined);
  assert.equal(inserted.length, 0);
  assert.deepEqual(urlPassthroughValues(sandbox), [false]);
});

test("stale granted mirror with absent cookie: GA stays denied default, Clarity off", () => {
  const { sandbox, inserted } = runBootstrap({ cookie: "" });
  assert.deepEqual(JSON.parse(JSON.stringify(gaStates(sandbox))), [["default", "denied"]]);
  assert.deepEqual(urlPassthroughValues(sandbox), [false]);
  assert.equal(sandbox.__liaisonClarityConsent, false);
  assert.equal(sandbox.__liaisonClarityLoaded, undefined);
  assert.equal(inserted.length, 0);
});

test("granted cookie: GA granted update and Clarity loads despite stale mirror epoch", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(true))}`;
  const { sandbox, inserted, clarityCalls } = runBootstrap({ cookie });
  assert.deepEqual(JSON.parse(JSON.stringify(gaStates(sandbox))), [
    ["default", "denied"],
    ["update", "granted"],
  ]);
  assert.equal(sandbox.__liaisonClarityConsent, true);
  assert.equal(inserted.length, 1);
  assert.deepEqual(urlPassthroughValues(sandbox), [true]);
  assert.deepEqual(JSON.parse(JSON.stringify(clarityCalls)), [["consent", true]]);
});

test("duplicate consent cookies in bootstrap: any decline wins", () => {
  const granted = encodeURIComponent(consentValue(true));
  const declined = encodeURIComponent(consentValue(false, "epoch-2"));
  for (const cookie of [
    `liaison_cookie_consent=${granted}; liaison_cookie_consent=${declined}`,
    `liaison_cookie_consent=${declined}; liaison_cookie_consent=${granted}`,
  ]) {
    const { sandbox, inserted } = runBootstrap({ cookie });
    assert.deepEqual(JSON.parse(JSON.stringify(gaStates(sandbox))), [
      ["default", "denied"],
      ["update", "denied"],
    ]);
    assert.equal(sandbox.__liaisonClarityConsent, false);
    assert.equal(inserted.length, 0);
  }
});

test("round9 census catches unconditional GTM, noscript, and raw gtag", () => {
  const bootstrap = [
    "<script>function readLiaisonConsent() { return document.cookie; }",
    'gtag("consent", "default", {});</script>',
  ].join("\n");
  const unconditional = [
    "<html><head>", bootstrap,
    '<script>(function(w,d,s,l,i){j.src="https://www.googletagmanager.com/gtm.js?id="+i;})(window,document,"script","dataLayer","GTM-X");</script>',
    "</head></html>",
  ].join("\n");
  assert.ok(censusViolations(unconditional).length >= 1);
  const noscript = [
    "<html><head>", bootstrap, "</head><body>",
    '<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-X"></iframe></noscript>',
    "</body></html>",
  ].join("\n");
  assert.ok(censusViolations(noscript).length >= 1);
  const rawEvent = [
    "<html><head>", bootstrap, "</head><body>",
    '<script>window.gtag("event", "select_content", { utmSource: "x" });</script>',
    "</body></html>",
  ].join("\n");
  assert.ok(censusViolations(rawEvent).length >= 1);
  const ask = fs.readFileSync(
    path.join(repoRoot, "scenarios", "ask-client-for-payment.html"),
    "utf8",
  );
  assert.deepEqual(censusViolations(ask), []);
  assert.match(ask, /__liaisonEarlyGtagWrapped/);
  assert.match(ask, /__liaisonLoadGtm = function/);
  assert.doesNotMatch(ask, /ns\.html/);
});

test("round9 early wrapper drops camelCase direct keys in event set config", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-1"))}`;
  const { sandbox } = runBootstrap({ cookie });
  sandbox.gtag("event", "select_content", {
    content_type: "scenario_cta",
    item_id: "ask-client-for-payment:topbar",
    utmSource: "secret-a",
    utmCampaign: "secret-b",
    userId: "secret-c",
    sessionId: "secret-d",
    campaignName: "secret-e",
    consentEpoch: "epoch-1",
    utm_source: "secret-f",
  });
  sandbox.gtag("set", "utmSource", "secret-g");
  sandbox.gtag("set", "note", "utmSource=secret-h");
  sandbox.gtag("set", { utmMedium: "secret-i", page_title: "Pricing" });
  sandbox.gtag("config", "G-TEST", {
    utmSource: "secret-j",
    userId: "secret-k",
    page_location: "https://liaisonreply.com/pricing?utm_source=secret-l",
    page_referrer: "https://example.com/?utm_source=secret-m",
  });
  const serialized = JSON.stringify(sandbox.dataLayer.map((args) => [...args]));
  assert.doesNotMatch(serialized, /secret-[a-m]/);
  assert.match(serialized, /scenario_cta/);
  assert.match(serialized, /Pricing/);
});

test("round9 early wrapper epoch mismatch and tombstone strip granted", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-2"))}`;
  const { sandbox } = runBootstrap({ cookie });
  sandbox.gtag("event", "landing_cta_clicked", {
    cta_surface: "hero",
    utm_source: "stale-source",
    consent_epoch: "epoch-1",
  });
  let serialized = JSON.stringify(sandbox.dataLayer.map((args) => [...args]));
  assert.doesNotMatch(serialized, /stale-source/);
  sandbox.gtag("event", "landing_cta_clicked", {
    cta_surface: "hero",
    utm_source: "fresh-source",
    consentEpoch: "epoch-2",
  });
  serialized = JSON.stringify(sandbox.dataLayer.map((args) => [...args]));
  assert.match(serialized, /fresh-source/);
});

test("round10 early wrapper consent override and control clamp", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-1"))}`;
  const { sandbox } = runBootstrap({ cookie });
  sandbox.gtag("consent", "update", {
    analytics_storage: "granted",
    ad_storage: "granted",
  });
  sandbox.gtag("set", "url_passthrough", true);
  sandbox.gtag("set", "ads_data_redaction", false);
  sandbox.gtag("event", "landing_cta_clicked", {
    surface: "hero",
    url_passthrough: true,
    send_page_view: true,
  });
  sandbox.gtag("get", "G-TEST", "client_id", () => {});
  const calls = sandbox.dataLayer.map((args) => [...args]);
  const consent = calls.filter((args) => args[0] === "consent").at(-1);
  assert.equal(consent[2].analytics_storage, "denied");
  assert.equal(consent[2].ad_storage, "denied");
  const serialized = JSON.stringify(calls);
  assert.doesNotMatch(serialized, /"url_passthrough",true/);
  assert.doesNotMatch(serialized, /"ads_data_redaction",false/);
  assert.equal(calls.some((args) => args[0] === "get"), false);
  const event = calls.filter((args) => args[0] === "event").at(-1);
  assert.equal(event[2].url_passthrough, undefined);
  assert.equal(event[2].send_page_view, undefined);
});

test("round11 early wrapper destination epoch path scrub deck parity", () => {
  for (const page of ["index.html", "deck/index.html"]) {
    const html = fs.readFileSync(path.join(repoRoot, page), "utf8");
    const bootstrap = analyzeHtml(html).bootstraps[0];
    assert.ok(bootstrap, `${page} bootstrap present`);
    const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-2"))}`;
    const { sandbox } = runBootstrapScript(bootstrap.content, { cookie });
    sandbox.location = { origin: "https://liaisonreply.com" };
    sandbox.gtag("event", "landing_cta_clicked", {
      destination_path:
        "https://liaisonreply.com/auth/register?utm_source=stale&consent_epoch=epoch-1",
      page_location:
        "https://liaisonreply.com/reset/secret-token-value?utm_source=stale2",
      cta_label:
        "go /token/secretvalue now /abcdefghijklmnopqrstuvwxyz0123456789 end",
      method: "google",
    });
    sandbox.gtag("event", "landing_cta_clicked", {
      destination_path:
        "https://liaisonreply.com/auth/register?utm_source=fresh&consent_epoch=epoch-2",
    });
    const calls = sandbox.dataLayer.map((args) => [...args]);
    const events = calls.filter(
      (args) => args[0] === "event" && args[1] === "landing_cta_clicked",
    );
    assert.equal(events.length, 2, page);
    assert.doesNotMatch(JSON.stringify(events[0]), /stale|secret/, page);
    assert.match(events[0][2].page_location, /\[redacted\]/, page);
    assert.match(events[0][2].cta_label, /\[redacted\]/, page);
    assert.equal(events[0][2].method, "google", page);
    assert.match(events[1][2].destination_path, /utm_source=fresh/, page);
    assert.doesNotMatch(events[1][2].destination_path, /consent_epoch/, page);
  }
});

test("round12 early wrapper prototype keys normalized never throw", () => {
  const cookie = `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-2"))}`;
  const { sandbox } = runBootstrap({ cookie });
  sandbox.location = { origin: "https://liaisonreply.com" };
  // Prototype keys as values and as param names never throw
  // and never ride the allowlist.
  sandbox.gtag("event", "landing_cta_clicked", {
    action: "toString",
    cta_label: "__proto__",
    surface: "constructor",
    toString: "polluted",
    __proto__: { polluted: true },
    method: "google",
  });
  sandbox.gtag("event", "toString", { surface: "hero" });
  sandbox.gtag("set", "toString", "polluted");
  const calls = sandbox.dataLayer.map((args) => [...args]);
  const events = calls.filter(
    (args) => args[0] === "event" && args[1] === "landing_cta_clicked",
  );
  assert.equal(events.length, 1);
  assert.equal(events[0][2].toString, undefined);
  assert.equal({}.polluted, undefined);
  assert.equal(
    calls.some((args) => args[0] === "set" && args[1] === "toString"),
    false,
  );
});

test("round13 early wrapper decliner persona strip, granted rides", () => {
  const declinedCookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-2"))}`;
  const declined = runBootstrap({ cookie: declinedCookie });
  declined.sandbox.gtag("event", "landing_cta_clicked", {
    persona_slug: "diplomat",
    persona_name: "Diplomat",
    persona_id: "persona-1",
    surface: "hero",
  });
  let serialized = JSON.stringify(
    declined.sandbox.dataLayer.map((args) => [...args]),
  );
  assert.doesNotMatch(serialized, /diplomat|Diplomat|persona-1/);
  assert.match(serialized, /hero/);
  const grantedCookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-3"))}`;
  const granted = runBootstrap({ cookie: grantedCookie });
  granted.sandbox.gtag("event", "landing_cta_clicked", {
    persona_name: "Diplomat",
    surface: "hero",
  });
  serialized = JSON.stringify(
    granted.sandbox.dataLayer.map((args) => [...args]),
  );
  assert.match(serialized, /Diplomat/);
});

test("round13 early wrapper oversized tombstone fails closed", () => {
  const cookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-2"))}`;
  const oversized = "x".repeat(300000);
  const { sandbox } = runBootstrapScript(
    analyzeHtml(fs.readFileSync(path.join(repoRoot, "index.html"), "utf8"))
      .bootstraps[0].content,
    {
      cookie,
      windowVariants: {
        localStorage: {
          getItem: (key) =>
            key === "liaison_attribution_cleared"
              ? oversized
              : consentValue(true, "stale-epoch"),
          setItem: () => {},
          removeItem: () => {},
        },
      },
    },
  );
  sandbox.gtag("event", "landing_cta_clicked", {
    action: "clean-action",
    surface: "hero",
  });
  const calls = sandbox.dataLayer.map((args) => [...args]);
  // Overflow fails closed: the event drops whole or every
  // string value strips; nothing clean rides either way.
  assert.doesNotMatch(JSON.stringify(calls), /clean-action|hero/);
});

test("round13 500 declined Clarity denied and cookies deleted", () => {
  const html = fs.readFileSync(path.join(repoRoot, "500.html"), "utf8");
  const bootstrap = analyzeHtml(html).bootstraps[0];
  assert.ok(bootstrap, "500 bootstrap present");
  const calls = [];
  const declinedCookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-2"))}`;
  const declined = runBootstrapScript(bootstrap.content, {
    cookie: declinedCookie,
    windowVariants: {
      clarity: (...args) => calls.push(args),
    },
  });
  assert.equal(declined.sandbox.__liaisonClarityConsent, false);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ["consentv2", { ad_Storage: "denied", analytics_Storage: "denied" }],
    ["consent", false],
  ]);
  for (const name of ["_clck", "_clsk"]) {
    assert.ok(
      declined.cookieSets.some((entry) =>
        entry.startsWith(`${name}=;`) &&
        entry.includes("domain=.liaisonreply.com")),
      `${name} root domain delete`,
    );
    assert.ok(
      declined.cookieSets.some((entry) =>
        entry.startsWith(`${name}=;`) && !entry.includes("domain=")),
      `${name} host-only delete`,
    );
  }
  // Absent consent with no Clarity stub still deletes cookies.
  const absent = runBootstrapScript(bootstrap.content, { cookie: "" });
  assert.equal(absent.sandbox.__liaisonClarityConsent, false);
  assert.ok(absent.cookieSets.some((entry) => entry.startsWith("_clck=;")));
  assert.ok(absent.cookieSets.some((entry) => entry.startsWith("_clsk=;")));
});
