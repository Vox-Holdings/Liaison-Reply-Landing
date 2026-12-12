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

test("census: no HTML head reads consent from localStorage", () => {
  const files = htmlFiles();
  assert.ok(files.length >= 59, `expected at least 59 HTML files, got ${files.length}`);
  let bootstraps = 0;
  for (const file of files) {
    const head = headOf(fs.readFileSync(file, "utf8"));
    assert.equal(
      head.includes("localStorage"),
      false,
      `${path.relative(repoRoot, file)} head must not reference localStorage`,
    );
    if (head.includes("readLiaisonConsent") || head.includes("Consent-Gated Clarity")) {
      bootstraps += 1;
      assert.match(
        head,
        /document\.cookie/,
        `${path.relative(repoRoot, file)} bootstrap reads the consent cookie`,
      );
    }
  }
  assert.equal(bootstraps, 45);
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
