const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const LANDING_ID = "lr_landing_3b241101-e2bb-4255-8caf-4136c566a962";
const LANDING_PATTERN =
  /^lr_landing_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|id-\d+-[a-z0-9]{6,20})$/i;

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

function consentValue(continuity) {
  return JSON.stringify({
    necessary: true,
    continuity,
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
}

// Runs landing-posthog.js with the given consent state and returns the
// captured events plus storage, mirroring the growth contract harness.
function runLandingSender({ localStorageData = {} } = {}) {
  const sent = [];
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(),
    crypto: globalThis.crypto,
    location: {
      pathname: "/",
      search: "",
      href: "https://liaisonreply.com/",
      origin: "https://liaisonreply.com",
    },
    navigator: {},
    scrollY: 0,
    innerHeight: 1000,
    fetch: (url, init) => {
      sent.push(JSON.parse(init.body));
      return Promise.resolve();
    },
    addEventListener: () => {},
    document: {
      cookie: "",
      referrer: "",
      visibilityState: "visible",
      documentElement: { scrollHeight: 3000, clientHeight: 1000, scrollTop: 0 },
      body: { scrollHeight: 3000 },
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
  return { sandbox, sent };
}

// Runs site.js with a minimal DOM stub and returns the captured document
// click handlers so tests can simulate a CTA click.
function runSite({ localStorageData = {} } = {}) {
  const handlers = {};
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(),
    location: {
      pathname: "/",
      search: "",
      href: "https://liaisonreply.com/",
      origin: "https://liaisonreply.com",
    },
    navigator: {},
    syncLiaisonClarity: () => {},
    document: {
      cookie: "",
      referrer: "",
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      addEventListener: (type, fn) => {
        handlers[type] = fn;
      },
    },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  sandbox.window = sandbox;
  vm.runInNewContext(read("site.js"), sandbox);
  return { sandbox, handlers };
}

function fakeLink(href) {
  const attrs = { href };
  return {
    getAttribute: (name) => attrs[name] ?? null,
    setAttribute: (name, value) => {
      attrs[name] = value;
    },
    attrs,
  };
}

function clickLink(handlers, link) {
  const target = { closest: (selector) => (selector === "a" ? link : null) };
  handlers.click({ target });
  return link.attrs.href;
}

test("consenting visitor gets a namespaced stored landing id on every event", () => {
  const { sandbox, sent } = runLandingSender({
    localStorageData: { liaison_cookie_consent: consentValue(true) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.ok(pageview);
  assert.match(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(
    sandbox.localStorage.data.liaison_posthog_distinct_id,
    pageview.distinct_id,
  );
  sent.forEach((e) => assert.equal(e.distinct_id, pageview.distinct_id));
});

test("legacy unprefixed stored id is replaced with the namespaced format", () => {
  const { sandbox, sent } = runLandingSender({
    localStorageData: {
      liaison_cookie_consent: consentValue(true),
      liaison_posthog_distinct_id: "3b241101-e2bb-4255-8caf-4136c566a962",
    },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.match(pageview.distinct_id, LANDING_PATTERN);
  assert.notEqual(
    sandbox.localStorage.data.liaison_posthog_distinct_id,
    "3b241101-e2bb-4255-8caf-4136c566a962",
  );
});

test("declined consent stores no landing id and uses an ephemeral id", () => {
  const { sandbox, sent } = runLandingSender({
    localStorageData: { liaison_cookie_consent: consentValue(false) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.ok(pageview);
  assert.doesNotMatch(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

test("absent consent stores no landing id", () => {
  const { sandbox } = runLandingSender();
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

test("consent granted: app CTA click transports the landing id", () => {
  const { handlers } = runSite({
    localStorageData: {
      liaison_cookie_consent: consentValue(true),
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  const href = clickLink(
    handlers,
    fakeLink("https://app.liaisonreply.com/auth/register?utm_source=test"),
  );
  const url = new URL(href);
  assert.equal(url.searchParams.get("landing_distinct_id"), LANDING_ID);
  assert.equal(url.searchParams.get("utm_source"), "test");
});

test("consent declined: app CTA click transports nothing and strips any param", () => {
  const { handlers } = runSite({
    localStorageData: {
      liaison_cookie_consent: consentValue(false),
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  const href = clickLink(
    handlers,
    fakeLink(
      `https://app.liaisonreply.com/auth/register?landing_distinct_id=${LANDING_ID}`,
    ),
  );
  assert.equal(new URL(href).searchParams.has("landing_distinct_id"), false);
});

test("consent absent: app CTA click transports nothing", () => {
  const { handlers } = runSite({
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  const href = clickLink(
    handlers,
    fakeLink("https://app.liaisonreply.com/auth/register"),
  );
  assert.equal(new URL(href).searchParams.has("landing_distinct_id"), false);
});

test("non-app links are never rewritten", () => {
  const { handlers } = runSite({
    localStorageData: {
      liaison_cookie_consent: consentValue(true),
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  const href = clickLink(handlers, fakeLink("https://example.com/page"));
  assert.equal(href, "https://example.com/page");
});

test("declining consent clears the stored landing id", () => {
  const siteJs = read("site.js");
  assert.match(
    siteJs,
    /function clearContinuityStorage\(\) \{[\s\S]*?safeRemove\(LANDING_DISTINCT_ID_KEY\)/,
  );
});

test("CTA analytics destination strips the transported id", () => {
  const siteJs = read("site.js");
  assert.match(
    siteJs,
    /url\.searchParams\.delete\(LANDING_DISTINCT_ID_PARAM\)/,
  );
});
