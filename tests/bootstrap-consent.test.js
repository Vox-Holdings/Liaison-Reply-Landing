const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");

function htmlFiles(dir = repoRoot) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...htmlFiles(full));
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out;
}

function headOf(html) {
  const end = html.indexOf("</head>");
  return end === -1 ? html : html.slice(0, end);
}

function consentValue(continuity, consentEpoch = "epoch-1") {
  return JSON.stringify({
    necessary: true,
    continuity,
    consentEpoch,
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
}

// Runs the inline head bootstrap from index.html in a stub browser.
// localStorage carries a stale granted mirror in every scenario: it
// must never influence the outcome.
function runBootstrap({ cookie = "" } = {}) {
  const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
  const match = html.match(
    /<!-- Consent Mode[^>]*-->\s*<script>([\s\S]*?)<\/script>/,
  );
  assert.ok(match, "head bootstrap script present");
  const clarityCalls = [];
  const inserted = [];
  const sandbox = {
    console,
    document: {
      cookie,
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
  sandbox.window = sandbox;
  vm.runInNewContext(match[1], sandbox);
  if (typeof sandbox.clarity === "function" && sandbox.clarity.q) {
    for (const args of sandbox.clarity.q) clarityCalls.push([...args]);
  }
  return { sandbox, clarityCalls, inserted };
}

function gaStates(sandbox) {
  return sandbox.dataLayer
    .map((args) => [...args])
    .filter((args) => args[0] === "consent")
    .map((args) => [args[1], args[2].analytics_storage]);
}

test("census: any HTML loading GTM, GA, or Clarity carries the consent bootstrap first", () => {
  const files = htmlFiles();
  assert.ok(files.length >= 59, `expected at least 59 HTML files, got ${files.length}`);
  // Tracker load signals anywhere in the file. A page that loads a
  // tracker without the consent bootstrap in its head, before the
  // tracker, fails regardless of how many pages carry the bootstrap:
  // the count is reported as info, never asserted as an exact total,
  // so adding a correctly bootstrapped page cannot break this test
  // and adding an unbootstrapped tracker page always does.
  const trackerPatterns = [
    /googletagmanager\.com/i,
    /google-analytics\.com/i,
    /clarity\.ms/i,
    /\bgtag\s*\(\s*[\"']/,
    /window\.clarity\b/,
  ];
  let bootstraps = 0;
  let trackerPages = 0;
  for (const file of files) {
    const html = fs.readFileSync(file, "utf8");
    const head = headOf(html);
    const relative = path.relative(repoRoot, file);
    assert.equal(
      head.includes("localStorage"),
      false,
      `${relative} head must not reference localStorage`,
    );
    const hasBootstrap =
      head.includes("readLiaisonConsent") ||
      head.includes("Consent-Gated Clarity");
    if (hasBootstrap) {
      bootstraps += 1;
      assert.match(
        head,
        /document\.cookie/,
        `${relative} bootstrap reads the consent cookie`,
      );
    }
    const trackerIndex = trackerPatterns.reduce((earliest, pattern) => {
      const match = pattern.exec(html);
      return match && (earliest === -1 || match.index < earliest)
        ? match.index
        : earliest;
    }, -1);
    if (trackerIndex !== -1) {
      trackerPages += 1;
      assert.ok(
        hasBootstrap,
        `${relative} loads GTM, GA, or Clarity without the consent bootstrap`,
      );
      const bootstrapIndex = Math.max(
        head.indexOf("readLiaisonConsent"),
        head.indexOf("Consent-Gated Clarity"),
      );
      assert.ok(
        bootstrapIndex !== -1 && bootstrapIndex < trackerIndex,
        `${relative} consent bootstrap must precede tracker load`,
      );
    }
  }
  console.log(
    `census info: ${files.length} HTML files, ${trackerPages} tracker pages, ${bootstraps} consent bootstraps`,
  );
  assert.ok(trackerPages > 0, "census found tracker pages to check");
  assert.equal(
    bootstraps >= trackerPages,
    true,
    "every tracker page is bootstrapped",
  );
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
});

test("stale granted mirror with absent cookie: GA stays denied default, Clarity off", () => {
  const { sandbox, inserted } = runBootstrap({ cookie: "" });
  assert.deepEqual(JSON.parse(JSON.stringify(gaStates(sandbox))), [["default", "denied"]]);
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
