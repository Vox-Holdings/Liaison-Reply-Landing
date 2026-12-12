const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

test("trackLandingEvent forwards landing events to PostHog capture", () => {
  const siteJs = read("site.js");

  assert.match(
    siteJs,
    /window\.liaisonPostHogCapture\(eventName, payload\)/,
    "trackLandingEvent should forward each event to the PostHog capture helper"
  );

  assert.match(
    siteJs,
    /window\.gtag\("event", eventName, \{[\s\S]*transport_type: "beacon"[\s\S]*\}\)/,
    "GA4 forwarding should stay in place alongside PostHog"
  );

  assert.match(
    siteJs,
    /\.\.\.gaPayloadForConsent\(payload, consenting\)/,
    "GA payload must pass through the consent strip, never the raw payload"
  );
  assert.match(
    read("landing-posthog.js"),
    /exp2Variant\(consenting\)/,
    "variant reads must be consent gated in the sender"
  );
});

test("PostHog capture helper emits pageview, scroll quartiles, pricing reach, and CTA clicks", () => {
  const helper = read("landing-posthog.js");

  assert.match(helper, /us\.i\.posthog\.com/, "capture should target the PostHog ingestion host");
  assert.match(helper, /capture\("\$pageview"/, "pageview record is the independent session denominator");
  assert.match(helper, /landing_scroll_depth/, "scroll quartile events should be emitted");
  assert.match(helper, /\[25, 50, 75, 100\]/, "quartiles should be 25, 50, 75, and 100");
  assert.match(helper, /landing_pricing_reached/, "pricing section reach should be recorded");
  assert.match(helper, /landing_cta_clicked/, "CTA clicks should be recorded");
  assert.match(
    helper,
    /\$process_person_profile: false/,
    "events should not create person profiles or identify visitors"
  );
  assert.doesNotMatch(helper, /posthog-js|posthog\.init/, "no heavy PostHog library should be loaded");
});

test("home page and scenario pages load the PostHog capture helper", () => {
  assert.match(read("index.html"), /<script src="\.\/landing-posthog\.js"><\/script>/);
  assert.match(read("scenarios/index.html"), /<script src="\.\.\/landing-posthog\.js"><\/script>/);
  assert.match(read("scenarios/left-on-read.html"), /<script src="\.\.\/landing-posthog\.js"><\/script>/);
});

const vm = require("node:vm");

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function storage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
    removeItem: (key) => {
      delete data[key];
    },
    data,
  };
}

function runLandingSender({ sessionStorageData = {}, scrollHeight = 3000, innerHeight = 1000 } = {}) {
  const sent = [];
  const listeners = {};
  const sandbox = {
    localStorage: storage(),
    sessionStorage: storage(sessionStorageData),
    crypto: globalThis.crypto,
    location: { pathname: "/scenarios/left-on-read.html", search: "", href: "https://example.test/scenarios/left-on-read.html", origin: "https://example.test" },
    navigator: {},
    scrollY: 0,
    innerHeight,
    fetch: (url, init) => {
      sent.push(JSON.parse(init.body));
      return Promise.resolve();
    },
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    document: {
      // Granted continuity: stored session behavior under test here.
      // Declined and absent session behavior is pinned in
      // landing-identity-handoff.test.js.
      cookie: `liaison_cookie_consent=${encodeURIComponent(
        JSON.stringify({
          necessary: true,
          continuity: true,
          consentEpoch: "epoch-1",
          updatedAt: "2026-12-12T00:00:00.000Z",
        }),
      )}`,
      referrer: "",
      visibilityState: "visible",
      documentElement: { scrollHeight, clientHeight: innerHeight, scrollTop: 0 },
      body: { scrollHeight },
      addEventListener: () => {},
      querySelector: () => null,
    },
    URL,
    URLSearchParams,
    Blob,
    Date,
    Math,
    JSON,
    Uint8Array,
    Array,
    Object,
    Number,
    String,
    Set,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(read("landing-posthog.js"), sandbox);
  return { sandbox, sent, listeners };
}

test("granted landing sender stamps every event with a stored UUIDv7 session id", () => {
  const { sent, sandbox } = runLandingSender();
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.ok(pageview, "a $pageview should be sent on load");
  assert.match(pageview.properties.$session_id, UUID_V7);
  const ms = parseInt(pageview.properties.$session_id.replace(/-/g, "").slice(0, 12), 16);
  assert.ok(Math.abs(ms - Date.now()) < 60_000, "UUIDv7 should carry the current timestamp");
  sent.forEach((e) => assert.equal(e.properties.$session_id, pageview.properties.$session_id));
  assert.match(JSON.parse(sandbox.sessionStorage.data.liaison_posthog_session).id, UUID_V7);
});

test("granted landing sender replaces a stored UUIDv4 session id and keeps a stored UUIDv7 one", () => {
  const v4 = "3b241101-e2bb-4255-8caf-4136c566a962";
  const fresh = { liaison_posthog_session: JSON.stringify({ id: v4, lastSeen: Date.now() }) };
  const replaced = runLandingSender({ sessionStorageData: fresh }).sent[0].properties.$session_id;
  assert.notEqual(replaced, v4);
  assert.match(replaced, UUID_V7);

  const v7 = "019ae9a1-2b3c-7d4e-8f50-123456789abc";
  const kept = { liaison_posthog_session: JSON.stringify({ id: v7, lastSeen: Date.now(), consent_epoch: "epoch-1" }) };
  assert.equal(runLandingSender({ sessionStorageData: kept }).sent[0].properties.$session_id, v7);
});

test("$pageleave carries the $prev_pageview_* scroll and content fields", () => {
  const { sandbox, sent, listeners } = runLandingSender({ scrollHeight: 3000, innerHeight: 1000 });
  sandbox.scrollY = 1000;
  sandbox.document.documentElement.scrollTop = 1000;
  sandbox.requestAnimationFrame = undefined;
  listeners.scroll();
  sandbox.scrollY = 500;
  sandbox.document.documentElement.scrollTop = 500;
  listeners.pagehide();

  const leaves = sent.filter((e) => e.event === "$pageleave");
  assert.equal(leaves.length, 1);
  const p = leaves[0].properties;
  assert.equal(p.$prev_pageview_pathname, "/scenarios/left-on-read.html");
  assert.equal(typeof p.$prev_pageview_duration, "number");
  assert.equal(p.$prev_pageview_max_scroll, 1000);
  assert.equal(p.$prev_pageview_last_scroll, 500);
  assert.equal(p.$prev_pageview_max_scroll_percentage, 0.5);
  assert.equal(p.$prev_pageview_last_scroll_percentage, 0.25);
  assert.equal(p.$prev_pageview_max_content, 2000);
  assert.equal(p.$prev_pageview_last_content, 1500);
  assert.equal(p.$prev_pageview_max_content_percentage, 2000 / 3000);
  assert.equal(p.$prev_pageview_last_content_percentage, 0.5);
  assert.equal(typeof p.time_on_page_seconds, "number");
});

test("$pageleave on a page that fits the viewport reports full scroll depth", () => {
  const { sent, listeners } = runLandingSender({ scrollHeight: 800, innerHeight: 1000 });
  listeners.pagehide();
  const p = sent.find((e) => e.event === "$pageleave").properties;
  assert.equal(p.$prev_pageview_max_content_percentage, 1);
  assert.equal(p.$prev_pageview_max_scroll_percentage, 1);
});
