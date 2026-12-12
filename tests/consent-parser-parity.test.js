const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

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

// Parses real script elements in document order. HTML comments are
// stripped first, so a comment marker can never satisfy a bootstrap
// or tracker check.
function scriptElements(html) {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const scripts = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(withoutComments)) !== null) {
    // Unquoted src counts too: a script with any src, quoted or
    // not, is external and never an inline bootstrap parser.
    const srcMatch = match[1].match(
      /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i,
    );
    scripts.push({
      index: match.index,
      src: srcMatch ? srcMatch[1] || srcMatch[2] || srcMatch[3] : null,
      content: match[2],
    });
  }
  return scripts;
}

// Extracts a top-level function declaration by brace matching so the
// parity test runs the real parser code from each surface, not a copy.
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `${name} present`);
  let depth = 0;
  for (let index = source.indexOf("{", start); index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

// Full result, epoch included: granted carries the binding epoch,
// declined and absent carry null, matching the app parser contract.
function normalize(result) {
  if (!result || typeof result !== "object") {
    return { state: "absent", epoch: null };
  }
  if (result.continuity === false) {
    // Round 12: declined carries the newest decline epoch.
    const epoch =
      typeof result.consentEpoch === "string" && result.consentEpoch
        ? result.consentEpoch
        : typeof result.updatedAt === "string" && result.updatedAt
          ? result.updatedAt
          : null;
    return { state: "declined", epoch };
  }
  if (result.continuity === true) {
    const epoch =
      typeof result.consentEpoch === "string" && result.consentEpoch
        ? result.consentEpoch
        : typeof result.updatedAt === "string" && result.updatedAt
          ? result.updatedAt
          : null;
    return epoch
      ? { state: "granted", epoch }
      : { state: "absent", epoch: null };
  }
  return { state: "absent", epoch: null };
}

function runParser(code, cookie) {
  const sandbox = { document: { cookie }, console };
  sandbox.window = sandbox;
  vm.runInNewContext(`${code}\n;__result = readConsent();`, sandbox);
  return normalize(sandbox.__result);
}

function siteParser(cookie) {
  const source = read("site.js");
  const keyMatch = source.match(/const COOKIE_CONSENT_KEY = "[^"]+";/);
  assert.ok(keyMatch, "site consent key present");
  const code = [
    keyMatch[0],
    extractFunction(source, "readCookieValues"),
    extractFunction(source, "consentEpochOrderKey"),
    extractFunction(source, "isNewerConsentEpoch"),
    extractFunction(source, "readConsent"),
  ].join("\n");
  return runParser(code, cookie);
}

function senderParser(cookie) {
  const source = read("landing-posthog.js");
  const keyMatch = source.match(/const CONSENT_KEY = "[^"]+";/);
  assert.ok(keyMatch, "sender consent key present");
  const code = [
    keyMatch[0].replace("CONSENT_KEY", "COOKIE_CONSENT_KEY"),
    extractFunction(source, "readCookieValues").replaceAll(
      "CONSENT_KEY",
      "COOKIE_CONSENT_KEY",
    ),
    extractFunction(source, "consentEpochOrderKey"),
    extractFunction(source, "isNewerConsentEpoch"),
    extractFunction(source, "readConsent"),
  ].join("\n");
  return runParser(code.replaceAll("COOKIE_CONSENT_KEY", "CONSENT_KEY"), cookie);
}

// Every head bootstrap in the repo, found by parsing script elements
// and requiring the real parser function inside an inline script.
// A comment or a script src cannot count as a bootstrap.
function bootstrapParsers() {
  const parsers = [];
  for (const file of htmlFiles()) {
    const html = fs.readFileSync(file, "utf8");
    for (const script of scriptElements(html)) {
      if (!script.src && script.content.includes("function readLiaisonConsent(")) {
        parsers.push({
          file: path.relative(repoRoot, file),
          code: [
            extractFunction(script.content, "consentEpochOrderKey"),
            extractFunction(script.content, "isNewerConsentEpoch"),
            extractFunction(script.content, "readLiaisonConsent").replace(
              "readLiaisonConsent",
              "readConsent",
            ),
          ].join("\n"),
        });
      }
    }
  }
  return parsers;
}

// App-shaped reference: mirrors parseConsentCookie in the app
// lib/landingIdentityMerge.ts. Granted requires every duplicate
// granted under one string consent epoch (consentEpoch, falling back
// to updatedAt); any explicit decline wins; anything else is absent.
function appParser(cookie) {
  const values = cookie
    .split(";")
    .map((item) => item.trim())
    .filter((item) => item.startsWith("liaison_cookie_consent="))
    .map((entry) => {
      const raw = entry.slice("liaison_cookie_consent=".length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    });
  if (values.length === 0) return { state: "absent", epoch: null };
  let sawGranted = false;
  let sawAbsent = false;
  const epochs = new Set();
  let newestDecline = null;
  let newestDeclineKey = null;
  const orderKey = (epoch, updatedAt) => {
    const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
    if (epoch) {
      const web = String(epoch).match(/^(\d{10,16})-/);
      if (web) return [Number(web[1]), 2, String(epoch)];
      const iso = Date.parse(epoch);
      if (Number.isFinite(iso)) return [iso, 2, String(epoch)];
    }
    return [Number.isFinite(updatedMs) ? updatedMs : 0, 0, epoch || ""];
  };
  for (const raw of values) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.continuity === false) {
        const epoch =
          typeof parsed.consentEpoch === "string" && parsed.consentEpoch
            ? parsed.consentEpoch
            : typeof parsed.updatedAt === "string" && parsed.updatedAt
              ? parsed.updatedAt
              : null;
        const key = orderKey(epoch, parsed.updatedAt);
        if (!newestDeclineKey ||
            key[0] > newestDeclineKey[0] ||
            (key[0] === newestDeclineKey[0] &&
              (key[1] > newestDeclineKey[1] ||
                (key[1] === newestDeclineKey[1] &&
                  key[2] > newestDeclineKey[2])))) {
          newestDeclineKey = key;
          newestDecline = { state: "declined", epoch };
        }
        continue;
      }
      if (parsed?.continuity === true) {
        sawGranted = true;
        const epoch =
          typeof parsed.consentEpoch === "string" && parsed.consentEpoch
            ? parsed.consentEpoch
            : typeof parsed.updatedAt === "string" && parsed.updatedAt
              ? parsed.updatedAt
              : null;
        if (epoch) epochs.add(epoch);
        else sawAbsent = true;
      } else {
        sawAbsent = true;
      }
    } catch {
      sawAbsent = true;
    }
  }
  if (newestDecline) return newestDecline;
  return sawGranted && !sawAbsent && epochs.size === 1
    ? { state: "granted", epoch: [...epochs][0] }
    : { state: "absent", epoch: null };
}

function cookieOf(...values) {
  return values
    .map((value) => `liaison_cookie_consent=${encodeURIComponent(value)}`)
    .join("; ");
}

function consent(fields) {
  return JSON.stringify({ necessary: true, ...fields });
}

const granted = consent({
  continuity: true,
  consentEpoch: "epoch-1",
  updatedAt: "2026-12-12T00:00:00.000Z",
});
const grantedOtherEpoch = consent({
  continuity: true,
  consentEpoch: "epoch-2",
  updatedAt: "2026-12-12T01:00:00.000Z",
});
const declined = consent({
  continuity: false,
  consentEpoch: "epoch-2",
  updatedAt: "2026-12-12T01:00:00.000Z",
});

const fixtures = [
  ["granted", cookieOf(granted), "granted"],
  ["declined", cookieOf(declined), "declined"],
  ["absent", "", "absent"],
  ["junk json", cookieOf("{junk"), "absent"],
  ["granted without epoch or updatedAt", cookieOf(consent({ continuity: true })), "absent"],
  [
    "granted with updatedAt only",
    cookieOf(consent({ continuity: true, updatedAt: "2026-12-12T00:00:00.000Z" })),
    "granted",
  ],
  [
    "granted with numeric epoch",
    cookieOf(consent({ continuity: true, consentEpoch: 12345 })),
    "absent",
  ],
  [
    "granted with numeric epoch and string updatedAt",
    cookieOf(
      consent({
        continuity: true,
        consentEpoch: 12345,
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
    ),
    "granted",
  ],
  ["duplicate granted same epoch", cookieOf(granted, granted), "granted"],
  ["duplicate granted different epochs", cookieOf(granted, grantedOtherEpoch), "absent"],
  ["granted then declined", cookieOf(granted, declined), "declined"],
  [
    "duplicate declines older first",
    cookieOf(
      consent({
        continuity: false,
        consentEpoch: "1765497600000-olddecline",
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
      consent({
        continuity: false,
        consentEpoch: "1765501200000-newdecline",
        updatedAt: "2026-12-12T01:00:00.000Z",
      }),
    ),
    "declined",
  ],
  [
    "duplicate declines newer first",
    cookieOf(
      consent({
        continuity: false,
        consentEpoch: "1765501200000-newdecline",
        updatedAt: "2026-12-12T01:00:00.000Z",
      }),
      consent({
        continuity: false,
        consentEpoch: "1765497600000-olddecline",
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
    ),
    "declined",
  ],
  ["declined then granted", cookieOf(declined, granted), "declined"],
  ["granted beside junk", cookieOf(granted, "{junk"), "absent"],
  ["declined beside junk", cookieOf(declined, "{junk"), "declined"],
  [
    "continuity as string",
    cookieOf(consent({ continuity: "true", consentEpoch: "epoch-1" })),
    "absent",
  ],
  ["continuity missing", cookieOf(consent({ consentEpoch: "epoch-1" })), "absent"],
  ["array value", cookieOf("[1,2]"), "absent"],
  ["null value", cookieOf("null"), "absent"],
  [
    "duplicate numeric epoch with same updatedAt",
    cookieOf(
      consent({
        continuity: true,
        consentEpoch: 12345,
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
      consent({
        continuity: true,
        consentEpoch: 99999,
        updatedAt: "2026-12-12T00:00:00.000Z",
      }),
    ),
    "granted",
  ],
  [
    "epoch via consentEpoch matches epoch via updatedAt",
    cookieOf(
      consent({ continuity: true, consentEpoch: "epoch-1" }),
      consent({ continuity: true, updatedAt: "epoch-1" }),
    ),
    "granted",
  ],
];

const expectedEpochs = {
  granted: "epoch-1",
  "granted with updatedAt only": "2026-12-12T00:00:00.000Z",
  "granted with numeric epoch and string updatedAt":
    "2026-12-12T00:00:00.000Z",
  "duplicate granted same epoch": "epoch-1",
  "epoch via consentEpoch matches epoch via updatedAt": "epoch-1",
  "duplicate numeric epoch with same updatedAt":
    "2026-12-12T00:00:00.000Z",
};

test("consent parser parity: every bootstrap, site, sender, and app agree in full", () => {
  const bootstraps = bootstrapParsers();
  // All 45 bootstraps at this head execute in parity scope.
  assert.ok(
    bootstraps.length >= 45,
    `bootstraps found to execute: ${bootstraps.length}, want at least 45`,
  );
  console.log(`parity info: executing ${bootstraps.length} head bootstraps`);
  for (const [name, cookie, state] of fixtures) {
    const expected = {
      state,
      epoch: state === "granted"
        ? expectedEpochs[name]
        : name.startsWith("duplicate declines")
          ? "1765501200000-newdecline"
          : name === "declined" ||
              name === "granted then declined" ||
              name === "declined then granted" ||
              name === "declined beside junk"
            ? "epoch-2"
            : null,
    };
    assert.ok(
      state !== "granted" || expected.epoch,
      `fixture ${name} declares its expected epoch`,
    );
    assert.deepEqual(siteParser(cookie), expected, `site fixture: ${name}`);
    assert.deepEqual(senderParser(cookie), expected, `sender fixture: ${name}`);
    assert.deepEqual(appParser(cookie), expected, `app fixture: ${name}`);
    for (const bootstrap of bootstraps) {
      assert.deepEqual(
        runParser(bootstrap.code, cookie),
        expected,
        `bootstrap ${bootstrap.file} fixture: ${name}`,
      );
    }
  }
});

test("script src parsing: unquoted, single quoted, and double quoted all parse", () => {
  const scripts = scriptElements(
    [
      "<script src=./landing-posthog.js></script>",
      "<script src='./site.js'></script>",
      '<script src="./site.js"></script>',
      "<script>function readLiaisonConsent() {}</script>",
    ].join("\n"),
  );
  assert.deepEqual(
    scripts.map((script) => script.src),
    ["./landing-posthog.js", "./site.js", "./site.js", null],
  );
});
