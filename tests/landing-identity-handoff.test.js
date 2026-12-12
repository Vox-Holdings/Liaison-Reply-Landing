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
  const reads = [];
  return {
    reads,
    getItem: (key) => {
      reads.push(key);
      return key in data ? data[key] : null;
    },
    setItem: (key, value) => {
      data[key] = String(value);
    },
    removeItem: (key) => {
      delete data[key];
    },
    data,
  };
}

function consentValue(continuity, consentEpoch = "epoch-1") {
  return JSON.stringify({
    necessary: true,
    continuity,
    consentEpoch,
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
}

// Domain, path, and Secure aware cookie jar: entries keyed by name
// plus domain plus path with their Secure flag, so a root domain
// cookie and a host-only cookie of the same name coexist, expiry only
// removes the exact variant written, and document.cookie serves all
// values, like a real browser. The jar view keeps the last written
// value per name for simple assertions.
function cookieJar(initial = {}, { rejectDomainCookies = false } = {}) {
  const entries = new Map();
  const jar = {};
  const sets = [];
  const keyFor = (name, domain, path = "/") => `${name}|${domain || ""}|${path}`;
  const refreshJar = () => {
    for (const name of Object.keys(jar)) delete jar[name];
    for (const [key, entry] of entries) {
      jar[key.split("|")[0]] = entry.value;
    }
  };
  for (const [name, value] of Object.entries(initial)) {
    entries.set(keyFor(name, ".liaisonreply.com"), { value, secure: true });
  }
  refreshJar();
  return {
    jar,
    sets,
    entries,
    seed(name, value, domain = "", path = "/", secure = false) {
      entries.set(keyFor(name, domain, path), { value, secure });
      refreshJar();
    },
    get cookie() {
      return [...entries].map(
        ([key, entry]) =>
          `${key.split("|")[0]}=${encodeURIComponent(entry.value)}`,
      ).join("; ");
    },
    set cookie(raw) {
      sets.push(raw);
      const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = decodeURIComponent(pair.slice(eq + 1));
      const domainAttr = attrs.find((attr) => /^domain=/i.test(attr));
      const domain = domainAttr ? domainAttr.split("=")[1] : "";
      const pathAttr = attrs.find((attr) => /^path=/i.test(attr));
      const path = pathAttr ? pathAttr.split("=")[1] : "/";
      const secure = attrs.some((attr) => /^secure$/i.test(attr));
      if (rejectDomainCookies && domain) {
        return;
      }
      const expired =
        attrs.some((attr) => /^expires=Thu, 01 Jan 1970/i.test(attr)) ||
        attrs.some((attr) => /^max-age=0$/i.test(attr));
      if (expired || value === "") {
        entries.delete(keyFor(name, domain, path));
      } else {
        entries.set(keyFor(name, domain, path), { value, secure });
      }
      refreshJar();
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
function runLandingSender({
  localStorageData = {},
  sessionStorageData = {},
  cookies = {},
  href = "https://liaisonreply.com/",
  search = "",
  referrer = "",
  windowVariants = {},
} = {}) {
  const sent = [];
  const jar = cookieJar(cookies);
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(sessionStorageData),
    crypto: globalThis.crypto,
    location: {
      pathname: "/",
      search,
      href,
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
      referrer,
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
  Object.assign(sandbox, windowVariants);
  sandbox.window = sandbox;
  vm.runInNewContext(read("landing-posthog.js"), sandbox);
  return { sandbox, sent, jar };
}

// Runs site.js with a minimal DOM stub and returns document handlers,
// registered controls, tracked events, and the cookie jar.
function runSite({ localStorageData = {}, cookies = {}, ctaLinks = [], appLinks = [], dataAppLinks = [], sessionLinks = [], search = "", rejectDomainCookies = false, hostname = "liaisonreply.com", windowVariants = {} } = {}) {
  const handlers = {};
  const jar = cookieJar(cookies, { rejectDomainCookies });
  const tracked = [];
  const gtagCalls = [];
  const necessaryOnly = fakeElement({ "data-cookie-action": "necessary-only" });
  const acceptAll = fakeElement({ "data-cookie-action": "accept-all" });
  const bySelector = {
    "[data-cookie-action]": [acceptAll, necessaryOnly],
    '[data-cookie-action="accept-all"]': [acceptAll],
    '[data-cookie-action="necessary-only"]': [necessaryOnly],
    "[data-cta-surface]": ctaLinks,
    "[data-session-primary]": sessionLinks,
    "[data-app-link]": dataAppLinks,
    'a[href^="https://app.liaisonreply.com"]': appLinks,
  };
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(),
    location: {
      pathname: "/",
      search,
      href: `https://${hostname}/${search}`,
      origin: `https://${hostname}`,
      hostname,
      protocol: "https:",
    },
    navigator: {},
    gtag: (...args) => {
      gtagCalls.push(args);
    },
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
  Object.assign(sandbox, windowVariants);
  sandbox.window = sandbox;
  vm.runInNewContext(read("site.js"), sandbox);
  return { sandbox, handlers, jar, tracked, gtagCalls, necessaryOnly, acceptAll };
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
  jar.seed("liaison_cookie_consent", consentValue(false, "epoch-2"), ".liaisonreply.com");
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

test("root domain consent cookie rejected on localhost: host-only fallback keeps the choice", () => {
  const { jar, acceptAll } = runSite({
    rejectDomainCookies: true,
    hostname: "localhost",
  });
  acceptAll.handlers.click();
  assert.equal(JSON.parse(jar.jar.liaison_cookie_consent).continuity, true);
  const hostOnly = jar.sets.find(
    (entry) =>
      entry.startsWith("liaison_cookie_consent=") && !/domain=/i.test(entry),
  );
  assert.ok(hostOnly);
});

test("root domain consent cookie rejected on production host: no host-only fallback", () => {
  const { jar, acceptAll } = runSite({ rejectDomainCookies: true });
  acceptAll.handlers.click();
  assert.equal(jar.jar.liaison_cookie_consent, undefined);
  const hostOnly = jar.sets.find(
    (entry) =>
      entry.startsWith("liaison_cookie_consent=") &&
      !/domain=/i.test(entry) &&
      !/expires=Thu, 01 Jan 1970/i.test(entry),
  );
  assert.equal(hostOnly, undefined);
});

test("root consent write deletes a stale host-only variant", () => {
  const { jar, acceptAll } = runSite({});
  jar.seed("liaison_cookie_consent", consentValue(false, "epoch-old"), "");
  acceptAll.handlers.click();
  assert.equal(
    jar.entries.has("liaison_cookie_consent||/"),
    false,
  );
  assert.equal(
    JSON.parse(jar.entries.get("liaison_cookie_consent|.liaisonreply.com|/").value)
      .continuity,
    true,
  );
});

test("duplicate consent cookies: any decline wins in any order, no transport", () => {
  for (const rootFirst of [true, false]) {
    const { handlers, jar } = runSite({
      localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
    });
    if (rootFirst) {
      jar.seed("liaison_cookie_consent", consentValue(true), ".liaisonreply.com");
      jar.seed("liaison_cookie_consent", consentValue(false, "epoch-2"), "");
    } else {
      jar.seed("liaison_cookie_consent", consentValue(false, "epoch-2"), "");
      jar.seed("liaison_cookie_consent", consentValue(true), ".liaisonreply.com");
    }
    activate(
      handlers,
      fakeElement({ href: "https://app.liaisonreply.com/auth/register" }),
    );
    assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
  }
});

test("consent epoch mints on state change and preserves on re-apply", () => {
  const { jar, acceptAll, necessaryOnly } = runSite({});
  acceptAll.handlers.click();
  const first = JSON.parse(jar.jar.liaison_cookie_consent);
  assert.equal(first.continuity, true);
  assert.ok(first.consentEpoch);
  acceptAll.handlers.click();
  const reapplied = JSON.parse(jar.jar.liaison_cookie_consent);
  assert.equal(reapplied.consentEpoch, first.consentEpoch);
  necessaryOnly.handlers.click();
  const declined = JSON.parse(jar.jar.liaison_cookie_consent);
  assert.equal(declined.continuity, false);
  assert.notEqual(declined.consentEpoch, first.consentEpoch);
  acceptAll.handlers.click();
  const regranted = JSON.parse(jar.jar.liaison_cookie_consent);
  assert.equal(regranted.continuity, true);
  assert.notEqual(regranted.consentEpoch, first.consentEpoch);
  assert.notEqual(regranted.consentEpoch, declined.consentEpoch);
});

test("declined and absent: no sessionStorage session id, in-memory per load only", () => {
  for (const cookies of [
    { liaison_cookie_consent: consentValue(false) },
    {},
  ]) {
    const first = runLandingSender({ cookies });
    const firstPageview = first.sent.find((e) => e.event === "$pageview");
    assert.ok(firstPageview.properties.$session_id);
    // Same load: every event shares the in-memory session id.
    first.sent.forEach((e) =>
      assert.equal(e.properties.$session_id, firstPageview.properties.$session_id),
    );
    assert.equal(
      first.sandbox.sessionStorage.data.liaison_posthog_session,
      undefined,
    );
    // Next load: a fresh session id, nothing carried over.
    const second = runLandingSender({ cookies });
    const secondPageview = second.sent.find((e) => e.event === "$pageview");
    assert.notEqual(
      secondPageview.properties.$session_id,
      firstPageview.properties.$session_id,
    );
    assert.equal(
      second.sandbox.sessionStorage.data.liaison_posthog_session,
      undefined,
    );
  }
});

test("declined: stored session record from a granted state is removed and ignored", () => {
  const storedId = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false) },
    sessionStorageData: {
      liaison_posthog_session: JSON.stringify({
        id: storedId,
        lastSeen: Date.now(),
      }),
    },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.notEqual(pageview.properties.$session_id, storedId);
  assert.equal(sandbox.sessionStorage.data.liaison_posthog_session, undefined);
});

test("declined and absent: URL and referrer query and fragment stripped, no UTM", () => {
  for (const cookies of [
    { liaison_cookie_consent: consentValue(false) },
    {},
  ]) {
    const { sent } = runLandingSender({
      cookies,
      href: "https://liaisonreply.com/pricing?utm_source=secret&ref_id=abc#section",
      search: "?utm_source=secret&ref_id=abc",
      referrer: "https://example.com/from?token=secret#frag",
    });
    const pageview = sent.find((e) => e.event === "$pageview");
    assert.equal(
      pageview.properties.$current_url,
      "https://liaisonreply.com/pricing",
    );
    assert.equal(pageview.properties.$referrer, "https://example.com/from");
    assert.equal(pageview.properties.$utm_source, undefined);
    const serialized = JSON.stringify(sent);
    assert.equal(serialized.includes("secret"), false);
    assert.equal(serialized.includes("ref_id"), false);
  }
});

test("granted: session id stored, full URL, referrer, and UTM kept", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
    href: "https://liaisonreply.com/pricing?utm_source=campaign#section",
    search: "?utm_source=campaign",
    referrer: "https://example.com/from?ref=partner#frag",
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  const stored = JSON.parse(
    sandbox.sessionStorage.data.liaison_posthog_session,
  );
  assert.equal(stored.id, pageview.properties.$session_id);
  assert.equal(
    pageview.properties.$current_url,
    "https://liaisonreply.com/pricing?utm_source=campaign#section",
  );
  assert.equal(
    pageview.properties.$referrer,
    "https://example.com/from?ref=partner#frag",
  );
  assert.equal(pageview.properties.$utm_source, "campaign");
});

function gaEvents(gtagCalls, eventName) {
  return gtagCalls
    .filter((args) => args[0] === "event" && args[1] === eventName)
    .map((args) => args[2]);
}

function urlPassthroughSets(gtagCalls) {
  return gtagCalls
    .filter((args) => args[0] === "set" && args[1] === "url_passthrough")
    .map((args) => args[2]);
}

const CTA_HREF_WITH_QUERY =
  "https://app.liaisonreply.com/auth/register?utm_source=secret-source&utm_medium=secret-medium&ref_id=secret-ref&scenario_id=secret-scenario&prefill=secret-prefill&context=secret-context&billing_interval=year#secret-fragment";

test("declined and absent CTA click: GA payload carries no query attribution anywhere", () => {
  for (const cookies of [
    { liaison_cookie_consent: consentValue(false) },
    {},
  ]) {
    const cta = fakeElement({
      href: CTA_HREF_WITH_QUERY,
      "data-cta-surface": "hero",
      "data-billing-interval": "year",
      textContent: "Start",
    });
    const { gtagCalls } = runSite({ cookies, ctaLinks: [cta] });
    cta.handlers.click();
    for (const eventName of ["landing_cta_clicked", "landing_interval_selected"]) {
      const events = gaEvents(gtagCalls, eventName);
      assert.equal(events.length, 1, eventName);
      assert.equal(
        events[0].destination_path,
        "https://app.liaisonreply.com/auth/register",
        eventName,
      );
      const serialized = JSON.stringify(events[0]);
      for (const forbidden of [
        "secret",
        "utm_",
        "ref_id",
        "scenario",
        "prefill",
        "context",
        "billing",
        "?",
        "#",
      ]) {
        assert.equal(
          serialized.includes(forbidden),
          false,
          `${eventName} GA payload must not contain ${forbidden}: ${serialized}`,
        );
      }
    }
  }
});

test("granted CTA click: GA payload unchanged, query attribution kept", () => {
  const cta = fakeElement({
    href: CTA_HREF_WITH_QUERY,
    "data-cta-surface": "hero",
    "data-billing-interval": "year",
    textContent: "Start",
  });
  const { gtagCalls } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    ctaLinks: [cta],
  });
  cta.handlers.click();
  const event = gaEvents(gtagCalls, "landing_cta_clicked")[0];
  assert.ok(event);
  for (const kept of [
    "utm_source=secret-source",
    "ref_id=secret-ref",
    "scenario_id=secret-scenario",
    "prefill=secret-prefill",
    "context=secret-context",
    "billing_interval=year",
  ]) {
    assert.ok(event.destination_path.includes(kept), kept);
  }
  assert.equal(event.billing_interval, "year");
});

test("trackLandingEvent GA strip: decliner keys drop, granted payload unchanged", () => {
  const payload = {
    cta_surface: "hero",
    destination_path: CTA_HREF_WITH_QUERY,
    utm_source: "secret-source",
    ref_id: "secret-ref",
    scenario_id: "secret-scenario",
    prefill_intent: "secret-prefill",
    context: "secret-context",
    billing_interval: "year",
    hero_variant: "B",
    exp2_variant: "B",
  };
  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    windowVariants: { __heroVariant: "B" },
  });
  declined.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    ...payload,
  });
  const declinedGa = gaEvents(declined.gtagCalls, "landing_cta_clicked")[0];
  assert.deepEqual(JSON.parse(JSON.stringify(declinedGa)), {
    cta_surface: "hero",
    destination_path: "https://app.liaisonreply.com/auth/register",
    transport_type: "beacon",
  });
  // PostHog side attaches no variant for a decliner either.
  const declinedPostHog = declined.tracked.find(
    (entry) => entry.eventName === "landing_cta_clicked",
  );
  assert.equal(declinedPostHog.payload.hero_variant, undefined);
  assert.equal(declinedPostHog.payload.exp2_variant, undefined);

  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    windowVariants: { __heroVariant: "B" },
  });
  granted.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    ...payload,
  });
  const grantedGa = gaEvents(granted.gtagCalls, "landing_cta_clicked")[0];
  assert.equal(grantedGa.destination_path, CTA_HREF_WITH_QUERY);
  assert.equal(grantedGa.utm_source, "secret-source");
  assert.equal(grantedGa.scenario_id, "secret-scenario");
  assert.equal(grantedGa.billing_interval, "year");
  assert.equal(grantedGa.hero_variant, "B");
});

test("declined and absent sender: variant keys never read, nothing attached", () => {
  for (const cookies of [
    { liaison_cookie_consent: consentValue(false) },
    {},
  ]) {
    const { sandbox, sent } = runLandingSender({
      cookies,
      localStorageData: {
        liaison_exp2_variant: "B",
        liaison_hero_variant: "B",
        hero_variant: "B",
      },
      windowVariants: { __exp2Variant: "B", __heroVariant: "B" },
    });
    sandbox.liaisonPostHogCapture("landing_cta_clicked", {
      hero_variant: "B",
      exp2_variant: "B",
      destination_path: CTA_HREF_WITH_QUERY,
    });
    for (const key of [
      "liaison_exp2_variant",
      "liaison_hero_variant",
      "hero_variant",
    ]) {
      assert.equal(
        sandbox.localStorage.reads.includes(key),
        false,
        `${key} must not be read without granted consent`,
      );
    }
    assert.ok(sent.length > 0);
    for (const event of sent) {
      assert.equal(event.properties.exp2_variant, undefined, event.event);
      assert.equal(event.properties.hero_variant, undefined, event.event);
    }
  }
});

test("granted sender: stored variants read and attached", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: {
      liaison_exp2_variant: "B",
      liaison_hero_variant: "A",
    },
  });
  assert.ok(sandbox.localStorage.reads.includes("liaison_exp2_variant"));
  assert.ok(sandbox.localStorage.reads.includes("liaison_hero_variant"));
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.equal(pageview.properties.exp2_variant, "B");
  assert.equal(pageview.properties.hero_variant, "A");
});

test("site url_passthrough dynamic per consent: init and banner flips", () => {
  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
  });
  assert.deepEqual(urlPassthroughSets(declined.gtagCalls), [false]);
  declined.acceptAll.handlers.click();
  assert.deepEqual(urlPassthroughSets(declined.gtagCalls), [false, true]);
  declined.necessaryOnly.handlers.click();
  assert.deepEqual(urlPassthroughSets(declined.gtagCalls), [false, true, false]);

  const absent = runSite({});
  assert.deepEqual(urlPassthroughSets(absent.gtagCalls), [false]);

  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
  });
  assert.deepEqual(urlPassthroughSets(granted.gtagCalls), [true]);
  granted.necessaryOnly.handlers.click();
  assert.deepEqual(urlPassthroughSets(granted.gtagCalls), [true, false]);
});

test("decline clears attribution cookies and re-grant does not resurrect CTA decoration", () => {
  const cta = fakeElement({
    "data-session-primary": "",
    "data-auth-path": "/auth/register",
    textContent: "Start Free",
  });
  const generic = fakeElement({
    href: "https://app.liaisonreply.com/auth/register?utm_source=x&ref_id=cancel-plans-text",
  });
  const stored = JSON.stringify({ utm_source: "x", ref_id: "cancel-plans-text" });
  const { sandbox, jar, acceptAll, necessaryOnly } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
      liaison_auth_hint: "1",
      liaison_deep_link_conduit: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search: "?utm_source=x&ref_id=cancel-plans-text&scenario_id=negative-feedback-from-boss",
    sessionLinks: [cta],
    appLinks: [generic],
  });
  assert.match(cta.attrs.href, /utm_source=x/);
  necessaryOnly.handlers.click();
  assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(jar.jar.lk_deeplink, undefined);
  assert.equal(jar.jar.liaison_auth_hint, undefined);
  assert.equal(jar.jar.liaison_deep_link_conduit, undefined);
  assert.doesNotMatch(cta.attrs.href, /utm_source|ref_id|scenario_id/);
  assert.doesNotMatch(generic.attrs.href, /utm_source|ref_id/);
  acceptAll.handlers.click();
  assert.equal(JSON.parse(jar.jar.liaison_cookie_consent).continuity, true);
  assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(jar.jar.lk_deeplink, undefined);
  assert.doesNotMatch(cta.attrs.href, /utm_source|ref_id|scenario_id/);
  assert.doesNotMatch(generic.attrs.href, /utm_source|ref_id/);
});

test("declined and absent loads do not decorate app links from the query", () => {
  for (const cookies of [{ liaison_cookie_consent: consentValue(false) }, {}]) {
    const cta = fakeElement({
      "data-session-primary": "",
      "data-auth-path": "/auth/register",
      textContent: "Start Free",
    });
    runSite({
      cookies,
      search: "?utm_source=x&ref_id=cancel-plans-text",
      sessionLinks: [cta],
    });
    assert.doesNotMatch(cta.attrs.href, /utm_source|ref_id/);
  }
});

test("data-app-link scenario params decorate only with continuity consent", () => {
  const makeLink = () =>
    fakeElement({
      "data-app-link": "",
      "data-auth-path": "/auth/register",
      "data-scenario-id": "difficult-boss",
      "data-scenario-surface": "landing_featured_playbooks",
      "data-prefill-message": "Can you stay late again tonight?",
      textContent: "Try this scenario",
    });

  for (const cookies of [{ liaison_cookie_consent: consentValue(false) }, {}]) {
    const link = makeLink();
    runSite({ cookies, dataAppLinks: [link] });
    assert.doesNotMatch(link.attrs.href, /scenario_id|scenario_surface/);
    assert.match(link.attrs.href, /prefill_message=/);
  }

  const grantedLink = makeLink();
  runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    dataAppLinks: [grantedLink],
  });
  assert.match(grantedLink.attrs.href, /scenario_id=difficult-boss/);
  assert.match(
    grantedLink.attrs.href,
    /scenario_surface=landing_featured_playbooks/,
  );
});

test("decline then re-grant in one load keeps data-app-link scenario params off", () => {
  const link = fakeElement({
    "data-app-link": "",
    "data-auth-path": "/auth/register",
    "data-scenario-id": "difficult-boss",
    "data-scenario-surface": "landing_featured_playbooks",
    "data-prefill-message": "Can you stay late again tonight?",
    textContent: "Try this scenario",
  });
  const { acceptAll, necessaryOnly } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    dataAppLinks: [link],
  });
  assert.match(link.attrs.href, /scenario_id=difficult-boss/);
  necessaryOnly.handlers.click();
  assert.doesNotMatch(link.attrs.href, /scenario_id|scenario_surface/);
  assert.match(link.attrs.href, /prefill_message=/);
  acceptAll.handlers.click();
  assert.doesNotMatch(link.attrs.href, /scenario_id|scenario_surface/);
  assert.match(link.attrs.href, /prefill_message=/);
});

test("dirty attribution cookie behind a clean local copy is reconciled away", () => {
  const cta = fakeElement({
    "data-session-primary": "",
    "data-auth-path": "/auth/register",
    textContent: "Start Free",
  });
  const { jar } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: JSON.stringify({ utm_source: "x", ref_id: "cancel-plans-text" }),
    },
    localStorageData: {
      lk_deeplink: JSON.stringify({ billing_interval: "month" }),
    },
    sessionLinks: [cta],
  });
  assert.doesNotMatch(cta.attrs.href, /utm_source|ref_id/);
  assert.doesNotMatch(jar.jar.lk_deeplink || "", /utm_source|ref_id/);
});
