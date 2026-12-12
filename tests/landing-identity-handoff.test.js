const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const LANDING_ID = "lr_landing_3b241101-e2bb-4255-8caf-4136c566a962";
const OTHER_LANDING_ID = "lr_landing_9b241101-e2bb-4255-8caf-4136c566a962";
const TRANSPORT_COOKIE = "liaison_landing_identity_transport";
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

// Minimal cookie jar: records every raw Set-Cookie style assignment so
// tests can assert attributes, and serves document.cookie reads.
function cookieJar(initial = {}, { rejectDomainCookies = false } = {}) {
  const jar = { ...initial };
  const sets = [];
  return {
    jar,
    sets,
    get cookie() {
      return Object.entries(jar)
        .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
        .join("; ");
    },
    set cookie(raw) {
      sets.push(raw);
      if (rejectDomainCookies && /;\s*domain=/i.test(raw)) {
        return;
      }
      const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = decodeURIComponent(pair.slice(eq + 1));
      const expired = attrs.some((attr) =>
        /^expires=Thu, 01 Jan 1970/i.test(attr),
      );
      if (expired || value === "") {
        delete jar[name];
      } else {
        jar[name] = value;
      }
    },
  };
}

function fakeElement(attrs = {}) {
  const handlers = {};
  return {
    attrs: { ...attrs },
    dataset: {},
    textContent: attrs.textContent || "",
    hidden: false,
    style: {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {} },
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    hasAttribute(name) {
      return name in this.attrs;
    },
    addEventListener(type, fn) {
      handlers[type] = fn;
    },
    focus: () => {},
    handlers,
  };
}

// Runs landing-posthog.js with the given consent cookie and localStorage
// and returns captured events plus storage and the cookie jar.
function runLandingSender({ localStorageData = {}, cookies = {} } = {}) {
  const sent = [];
  const jar = cookieJar(cookies);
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
      get cookie() {
        return jar.cookie;
      },
      set cookie(value) {
        jar.cookie = value;
      },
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
  return { sandbox, sent, jar };
}

// Runs site.js with a minimal DOM stub and returns document handlers,
// registered controls, tracked events, and the cookie jar.
function runSite({ localStorageData = {}, cookies = {}, ctaLinks = [], rejectDomainCookies = false } = {}) {
  const handlers = {};
  const jar = cookieJar(cookies, { rejectDomainCookies });
  const tracked = [];
  const necessaryOnly = fakeElement({ "data-cookie-action": "necessary-only" });
  const acceptAll = fakeElement({ "data-cookie-action": "accept-all" });
  const bySelector = {
    "[data-cookie-action]": [acceptAll, necessaryOnly],
    '[data-cookie-action="accept-all"]': [acceptAll],
    '[data-cookie-action="necessary-only"]': [necessaryOnly],
    "[data-cta-surface]": ctaLinks,
  };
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
    liaisonPostHogCapture: (eventName, payload) => {
      tracked.push({ eventName, payload });
    },
    document: {
      get cookie() {
        return jar.cookie;
      },
      set cookie(value) {
        jar.cookie = value;
      },
      referrer: "",
      querySelector: () => null,
      querySelectorAll: (selector) => bySelector[selector] || [],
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
  return { sandbox, handlers, jar, tracked, necessaryOnly, acceptAll };
}

function activate(handlers, link, type = "click", button = 0) {
  const target = { closest: (selector) => (selector === "a" ? link : null) };
  handlers[type]({ type, button, target });
}

test("consent cookie granted: sender stores a namespaced landing id on every event", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.ok(pageview);
  assert.match(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(pageview.properties.$process_person_profile, false);
  assert.equal(
    sandbox.localStorage.data.liaison_posthog_distinct_id,
    pageview.distinct_id,
  );
  sent.forEach((e) => assert.equal(e.distinct_id, pageview.distinct_id));
});

test("legacy unprefixed stored id is replaced with the namespaced format", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: {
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

test("declined consent cookie stores no landing id and uses an ephemeral id", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.ok(pageview);
  assert.doesNotMatch(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

test("stale localStorage granted with declined cookie authorizes nothing", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false) },
    localStorageData: { liaison_cookie_consent: consentValue(true) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.doesNotMatch(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(pageview.properties.consent_continuity, false);
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

test("stale localStorage granted with absent cookie authorizes nothing", () => {
  const { sandbox, sent } = runLandingSender({
    localStorageData: { liaison_cookie_consent: consentValue(true) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.doesNotMatch(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

test("cookie granted wins over stale localStorage declined", () => {
  const { sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_cookie_consent: consentValue(false) },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.match(pageview.distinct_id, LANDING_PATTERN);
  assert.equal(pageview.properties.consent_continuity, true);
});

test("granted app CTA click sets transport cookie and never mutates href", () => {
  const { handlers, jar } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  const href = "https://app.liaisonreply.com/auth/register?utm_source=test";
  const link = fakeElement({ href });
  const before = Date.now();
  activate(handlers, link);
  // Non-vacuity: removing the transport cookie write fails these.
  assert.equal(jar.jar[TRANSPORT_COOKIE], LANDING_ID);
  assert.equal(link.attrs.href, href);
  const raw = jar.sets.find((entry) => entry.startsWith(`${TRANSPORT_COOKIE}=`));
  assert.ok(raw);
  assert.match(raw, /domain=\.liaisonreply\.com/);
  assert.match(raw, /path=\//);
  assert.match(raw, /SameSite=Lax/);
  assert.match(raw, /secure/i);
  const expires = Date.parse(raw.match(/expires=([^;]+)/)[1]);
  const days = (expires - before) / 86400000;
  assert.ok(days > 0.9 && days <= 1.1, `expiry days ${days}`);
});

test("middle click auxclick button 1 transports, button 2 and right click do not", () => {
  const setup = () =>
    runSite({
      cookies: { liaison_cookie_consent: consentValue(true) },
      localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
    });
  const link = () => fakeElement({ href: "https://app.liaisonreply.com/chat" });

  const middle = setup();
  activate(middle.handlers, link(), "auxclick", 1);
  assert.equal(middle.jar.jar[TRANSPORT_COOKIE], LANDING_ID);

  const auxRight = setup();
  activate(auxRight.handlers, link(), "auxclick", 2);
  assert.equal(auxRight.jar.jar[TRANSPORT_COOKIE], undefined);

  const rightClick = setup();
  activate(rightClick.handlers, link(), "click", 2);
  assert.equal(rightClick.jar.jar[TRANSPORT_COOKIE], undefined);
});

test("declined consent click sets no transport and deletes an existing one", () => {
  const { handlers, jar } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(false),
      [TRANSPORT_COOKIE]: LANDING_ID,
    },
    localStorageData: {
      liaison_cookie_consent: consentValue(true),
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  activate(handlers, link);
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
  assert.equal(link.attrs.href, "https://app.liaisonreply.com/auth/register");
});

test("absent consent cookie with stale localStorage granted transports nothing", () => {
  const { handlers, jar } = runSite({
    cookies: { [TRANSPORT_COOKIE]: LANDING_ID },
    localStorageData: {
      liaison_cookie_consent: consentValue(true),
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  activate(
    handlers,
    fakeElement({ href: "https://app.liaisonreply.com/auth/register" }),
  );
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
});

test("consent cookie value change between visits flips transport (apex www divergence)", () => {
  const { handlers, jar } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  const link = fakeElement({ href: "https://app.liaisonreply.com/chat" });
  activate(handlers, link);
  assert.equal(jar.jar[TRANSPORT_COOKIE], LANDING_ID);
  // The shared root domain cookie now says declined, as if changed on www.
  jar.jar.liaison_cookie_consent = consentValue(false);
  activate(handlers, link);
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
});

test("lookalike origins never transport and are never rewritten", () => {
  const { handlers, jar } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  for (const href of [
    "https://app.liaisonreply.com.evil.example/auth/register",
    "https://app.liaisonreply.com@evil.example/auth/register",
    "https://evil.example/?next=https://app.liaisonreply.com/chat",
  ]) {
    const link = fakeElement({ href });
    activate(handlers, link);
    assert.equal(link.attrs.href, href);
  }
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
});

test("blocked sender: granted consent but no stored id transports nothing, no throw", () => {
  const { handlers, jar } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      [TRANSPORT_COOKIE]: OTHER_LANDING_ID,
    },
    localStorageData: {},
  });
  const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  assert.doesNotThrow(() => activate(handlers, link));
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
  assert.equal(link.attrs.href, "https://app.liaisonreply.com/auth/register");
});

test("crafted URL param is stripped and never used as the transport id", () => {
  const { handlers, jar } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  const link = fakeElement({
    href: `https://app.liaisonreply.com/auth/register?landing_distinct_id=${OTHER_LANDING_ID}&utm_source=test`,
  });
  activate(handlers, link);
  assert.equal(jar.jar[TRANSPORT_COOKIE], LANDING_ID);
  const url = new URL(link.attrs.href);
  assert.equal(url.searchParams.has("landing_distinct_id"), false);
  assert.equal(url.searchParams.get("utm_source"), "test");
});

test("declining consent clears stored landing id and transport cookie", () => {
  const { sandbox, jar, necessaryOnly } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      [TRANSPORT_COOKIE]: LANDING_ID,
    },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
  });
  assert.equal(typeof necessaryOnly.handlers.click, "function");
  necessaryOnly.handlers.click();
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
  assert.equal(JSON.parse(jar.jar.liaison_cookie_consent).continuity, false);
});

test("CTA analytics destination strips any legacy transported id", () => {
  const cta = fakeElement({
    href: `https://app.liaisonreply.com/auth/register?landing_distinct_id=${LANDING_ID}&utm_source=test`,
    "data-cta-surface": "hero",
    textContent: "Start",
  });
  const { tracked } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
    ctaLinks: [cta],
  });
  assert.equal(typeof cta.handlers.click, "function");
  cta.handlers.click();
  const event = tracked.find((entry) => entry.eventName === "landing_cta_clicked");
  assert.ok(event);
  assert.equal(event.payload.destination_path.includes("landing_distinct_id"), false);
  assert.equal(event.payload.destination_path.includes(LANDING_ID), false);
});

test("root domain consent cookie rejected: host-only fallback keeps the choice", () => {
  const { jar, acceptAll } = runSite({ rejectDomainCookies: true });
  acceptAll.handlers.click();
  assert.equal(JSON.parse(jar.jar.liaison_cookie_consent).continuity, true);
  const hostOnly = jar.sets.find(
    (entry) =>
      entry.startsWith("liaison_cookie_consent=") && !/domain=/i.test(entry),
  );
  assert.ok(hostOnly);
});
