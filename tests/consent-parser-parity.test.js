const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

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

function runParser(code, cookie) {
  const sandbox = { document: { cookie }, console };
  sandbox.window = sandbox;
  vm.runInNewContext(`${code}\n;__result = readConsent();`, sandbox);
  const result = sandbox.__result;
  if (!result) return "absent";
  if (result.continuity === true) return "granted";
  if (result.continuity === false) return "declined";
  return "absent";
}

function siteParser(cookie) {
  const source = read("site.js");
  const keyMatch = source.match(/const COOKIE_CONSENT_KEY = "[^"]+";/);
  assert.ok(keyMatch, "site consent key present");
  const code = [
    keyMatch[0],
    extractFunction(source, "readCookieValues"),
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
    extractFunction(source, "readConsent"),
  ].join("\n");
  // readConsent in the sender reads CONSENT_KEY directly.
  return runParser(code.replaceAll("COOKIE_CONSENT_KEY", "CONSENT_KEY"), cookie);
}

function bootstrapParser(cookie) {
  const html = read("index.html");
  const code = extractFunction(html, "readLiaisonConsent").replace(
    "readLiaisonConsent",
    "readConsent",
  );
  return runParser(code, cookie);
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
  if (values.length === 0) return "absent";
  let sawGranted = false;
  let sawAbsent = false;
  const epochs = new Set();
  for (const raw of values) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.continuity === false) return "declined";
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
  return sawGranted && !sawAbsent && epochs.size === 1 ? "granted" : "absent";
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
    "epoch via consentEpoch matches epoch via updatedAt",
    cookieOf(
      consent({ continuity: true, consentEpoch: "epoch-1" }),
      consent({ continuity: true, updatedAt: "epoch-1" }),
    ),
    "granted",
  ],
];

test("consent parser parity: bootstrap, site, sender, and app agree on every fixture", () => {
  for (const [name, cookie, expected] of fixtures) {
    const decisions = {
      bootstrap: bootstrapParser(cookie),
      site: siteParser(cookie),
      sender: senderParser(cookie),
      app: appParser(cookie),
    };
    assert.deepEqual(
      decisions,
      {
        bootstrap: expected,
        site: expected,
        sender: expected,
        app: expected,
      },
      `fixture: ${name}`,
    );
  }
});
