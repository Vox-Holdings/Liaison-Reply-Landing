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

// Domain aware cookie jar: entries keyed by name plus domain, so a
// root domain cookie and a host-only cookie of the same name coexist
// and document.cookie serves both values, like a real browser. The jar
// view keeps the last written value per name for simple assertions.
function cookieJar(initial = {}, { rejectDomainCookies = false } = {}) {
  const entries = new Map();
  const jar = {};
  const sets = [];
  const keyFor = (name, domain) => `${name}|${domain || ""}`;
  const refreshJar = () => {
    for (const name of Object.keys(jar)) delete jar[name];
    for (const [key, value] of entries) {
      jar[key.split("|")[0]] = value;
    }
  };
  for (const [name, value] of Object.entries(initial)) {
    entries.set(keyFor(name, ".liaisonreply.com"), value);
  }
  refreshJar();
  return {
    jar,
    sets,
    entries,
    seed(name, value, domain = "") {
      entries.set(keyFor(name, domain), value);
      refreshJar();
    },
    get cookie() {
      return [...entries].map(
        ([key, value]) =>
          `${key.split("|")[0]}=${encodeURIComponent(value)}`,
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
      if (rejectDomainCookies && domain) {
        return;
      }
      const expired = attrs.some((attr) =>
        /^expires=Thu, 01 Jan 1970/i.test(attr),
      );
      if (expired || value === "") {
        entries.delete(keyFor(name, domain));
      } else {
        entries.set(keyFor(name, domain), value);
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
  pageVariant = null,
  pathname = null,
} = {}) {
  const sent = [];
  const jar = cookieJar(cookies);
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(sessionStorageData),
    crypto: globalThis.crypto,
    location: {
      pathname: pathname || (pageVariant ? "/calm/" : "/"),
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
      querySelector: (selector) =>
        pageVariant && selector === "[data-page-attribution]"
          ? fakeElement({
              "data-page-attribution": "",
              "data-variant": pageVariant,
            })
          : null,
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
function runSite({ localStorageData = {}, cookies = {}, ctaLinks = [], rejectDomainCookies = false, hostname = "liaisonreply.com", windowVariants = {}, pageVariant = null, search = "", pathname = "/", senderAbsent = false } = {}) {
  const handlers = {};
  const jar = cookieJar(cookies, { rejectDomainCookies });
  const tracked = [];
  const gtagCalls = [];
  // Direct-beacon capture for sender-absent pages (cookies.html):
  // records each beacon/fetch body plus a snapshot of the stored
  // identity and consent cookie at send time, so tests can prove
  // the withdrawal rode the old id before storage was cleared.
  const beacons = [];
  const recordBeacon = (transport, url, body) => {
    beacons.push({
      transport,
      url,
      payload: JSON.parse(body),
      storedIdAtSend: sandbox.localStorage.data.liaison_posthog_distinct_id,
      storedAttributionAtSend: sandbox.localStorage.data.lk_deeplink,
      consentAtSend: jar.jar.liaison_cookie_consent,
    });
  };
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
      pathname,
      search,
      href: `https://${hostname}${pathname}${search}`,
      origin: `https://${hostname}`,
      hostname,
      protocol: "https:",
    },
    navigator: {
      sendBeacon: (url, blob) => {
        // Blob text is async in browsers; the stub Blob below
        // carries the raw body for synchronous assertion.
        recordBeacon("beacon", url, blob.__body);
        return true;
      },
    },
    fetch: (url, init) => {
      recordBeacon("fetch", url, init.body);
      return Promise.resolve();
    },
    Blob: class {
      constructor(parts) {
        this.__body = parts.join("");
      }
    },
    gtag: (...args) => {
      gtagCalls.push(args);
    },
    syncLiaisonClarity: () => {},
    ...(senderAbsent
      ? {}
      : {
          liaisonPostHogCapture: (eventName, payload) => {
            tracked.push({ eventName, payload });
          },
        }),
    document: {
      get cookie() {
        return jar.cookie;
      },
      set cookie(value) {
        jar.cookie = value;
      },
      referrer: "",
      querySelector: (selector) =>
        pageVariant && selector === "[data-page-attribution]"
          ? fakeElement({
              "data-page-attribution": "",
              "data-variant": pageVariant,
              "data-utm-source": "liaisonreply.com",
              "data-utm-medium": "landing-variant",
              "data-utm-campaign": "calm",
              "data-utm-content": "variant-calm",
            })
          : null,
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
  return { sandbox, handlers, jar, tracked, gtagCalls, necessaryOnly, acceptAll, beacons };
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
    jar.entries.has("liaison_cookie_consent|"),
    false,
  );
  assert.equal(
    JSON.parse(jar.entries.get("liaison_cookie_consent|.liaisonreply.com"))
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

test("declined and absent: URL stripped, referrer omitted, no UTM", () => {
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
    assert.equal(pageview.properties.$referrer, undefined);
    assert.equal(pageview.properties.$referring_domain, undefined);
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

test("declined and absent CTA click: GA sends nothing at all", () => {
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
      assert.equal(gaEvents(gtagCalls, eventName).length, 0, eventName);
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

test("trackLandingEvent GA gate: decliner sends no GA event, granted payload unchanged", () => {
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
  assert.equal(gaEvents(declined.gtagCalls, "landing_cta_clicked").length, 0);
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

test("calm sender, consenting: variant calm attached, stale exp2 and hero suppressed unread", () => {
  const { sandbox, sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true) },
    href: "https://liaisonreply.com/calm/",
    pageVariant: "calm",
    localStorageData: {
      liaison_exp2_variant: "B",
      liaison_hero_variant: "B",
    },
    windowVariants: { __exp2Variant: "B", __heroVariant: "B" },
  });
  sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    hero_variant: "B",
    exp2_variant: "B",
    variant: "stale",
    cta_surface: "calm-hero",
  });
  for (const key of ["liaison_exp2_variant", "liaison_hero_variant"]) {
    assert.equal(
      sandbox.localStorage.reads.includes(key),
      false,
      `${key} must not be read on a page-arm page`,
    );
  }
  assert.ok(sent.length >= 3);
  for (const event of sent) {
    assert.equal(event.properties.variant, "calm", event.event);
    assert.equal(event.properties.exp2_variant, undefined, event.event);
    assert.equal(event.properties.hero_variant, undefined, event.event);
  }
});

test("calm sender, declined and absent: no variant identity of any kind", () => {
  for (const cookies of [
    { liaison_cookie_consent: consentValue(false) },
    {},
  ]) {
    const { sandbox, sent } = runLandingSender({
      cookies,
      href: "https://liaisonreply.com/calm/",
      pageVariant: "calm",
      localStorageData: {
        liaison_exp2_variant: "B",
        liaison_hero_variant: "B",
      },
      windowVariants: { __exp2Variant: "B", __heroVariant: "B" },
    });
    sandbox.liaisonPostHogCapture("landing_cta_clicked", {
      hero_variant: "B",
      exp2_variant: "B",
      variant: "calm",
      cta_surface: "calm-hero",
    });
    for (const key of ["liaison_exp2_variant", "liaison_hero_variant"]) {
      assert.equal(sandbox.localStorage.reads.includes(key), false, key);
    }
    assert.deepEqual(sent.map((e) => e.event), ["$pageview"]);
    for (const event of sent) {
      assert.equal(event.properties.variant, undefined, event.event);
      assert.equal(event.properties.exp2_variant, undefined, event.event);
      assert.equal(event.properties.hero_variant, undefined, event.event);
    }
  }
});

test("calm trackLandingEvent: consenting carries variant calm, never stale hero", () => {
  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    windowVariants: { __heroVariant: "B" },
    pageVariant: "calm",
  });
  granted.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "calm-hero",
    hero_variant: "B",
    exp2_variant: "B",
  });
  const grantedEvent = granted.tracked.find(
    (entry) => entry.eventName === "landing_cta_clicked",
  );
  assert.equal(grantedEvent.payload.variant, "calm");
  assert.equal(grantedEvent.payload.hero_variant, undefined);
  assert.equal(grantedEvent.payload.exp2_variant, undefined);
  const grantedGa = gaEvents(granted.gtagCalls, "landing_cta_clicked")[0];
  assert.equal(grantedGa.variant, "calm");
  assert.equal(grantedGa.hero_variant, undefined);

  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    windowVariants: { __heroVariant: "B" },
    pageVariant: "calm",
  });
  declined.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "calm-hero",
    variant: "calm",
    hero_variant: "B",
  });
  const declinedEvent = declined.tracked.find(
    (entry) => entry.eventName === "landing_cta_clicked",
  );
  assert.equal(declinedEvent.payload.variant, undefined);
  assert.equal(declinedEvent.payload.hero_variant, undefined);
  assert.equal(gaEvents(declined.gtagCalls, "landing_cta_clicked").length, 0);
});


// --- Variant experiment pre-traffic batch (2026-12-14) ---
const TEST_SEARCH_A =
  "?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_a&utm_term=post_p001__block_b01";
const TEST_SEARCH_B =
  "?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_b&utm_term=post_p002__block_b01";

// Runs site.js then landing-posthog.js in one shared sandbox, in the
// page order both arm pages use, so accept identity can be traced
// from the accept event to the transport cookie.
function runBoth({ cookies = {}, localStorageData = {}, search = "", pathname = "/", pageVariant = null } = {}) {
  const site = runSite({ cookies, localStorageData, search, pathname, pageVariant });
  const sent = [];
  site.sandbox.fetch = (url, init) => {
    sent.push(JSON.parse(init.body));
    return Promise.resolve();
  };
  site.sandbox.crypto = globalThis.crypto;
  site.sandbox.navigator = {};
  site.sandbox.scrollY = 0;
  site.sandbox.innerHeight = 1000;
  site.sandbox.Blob = Blob;
  site.sandbox.Uint8Array = Uint8Array;
  site.sandbox.Array = Array;
  site.sandbox.Object = Object;
  site.sandbox.Number = Number;
  site.sandbox.String = String;
  site.sandbox.Set = Set;
  site.sandbox.clearTimeout = () => {};
  site.sandbox.addEventListener = () => {};
  site.sandbox.document.visibilityState = "visible";
  site.sandbox.document.documentElement = { scrollHeight: 3000, clientHeight: 1000, scrollTop: 0 };
  site.sandbox.document.body = { scrollHeight: 3000, classList: { toggle: () => {} } };
  // site.js captured a stub capture function; replace with the real
  // sender by loading landing-posthog.js into the same sandbox.
  const siteHandlers = { ...site.handlers };
  vm.runInNewContext(read("landing-posthog.js"), site.sandbox);
  // The stub keeps one handler per type; restore site.js handlers
  // (identity handoff) that the sender click listener overwrote.
  return { ...site, handlers: siteHandlers, sent };
}

function appLink() {
  return fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
    textContent: "Start Free",
  });
}

test("fresh accept identity: accept id equals transport id equals next event id, immediate click", () => {
  for (const [search, pathname, pageVariant, arm] of [
    [TEST_SEARCH_A, "/", null, "a"],
    [TEST_SEARCH_B, "/calm/", "calm", "b"],
  ]) {
    const run = runBoth({ search, pathname, pageVariant });
    // Pre-consent: only the stripped page count fired.
    assert.deepEqual(run.sent.map((e) => e.event), ["$pageview"]);
    assert.equal(run.sent[0].properties.experiment_arm, undefined);
    assert.equal(run.sent[0].properties.$utm_source, undefined);
    run.acceptAll.handlers.click();
    const accept = run.sent.find(
      (e) => e.event === "landing_cookie_action" && e.properties.action === "accept_all",
    );
    const denom = run.sent.find((e) => e.event === "test_landing_viewed");
    assert.ok(accept, "accept event");
    assert.ok(denom, "denominator event on fresh accept");
    assert.match(accept.distinct_id, LANDING_PATTERN);
    assert.equal(denom.distinct_id, accept.distinct_id);
    assert.equal(denom.properties.experiment_arm, arm);
    assert.equal(denom.properties.experiment_block_id, "b01");
    assert.ok(denom.properties.experiment_post_id);
    assert.equal(
      run.sandbox.localStorage.data.liaison_posthog_distinct_id,
      accept.distinct_id,
    );
    // Immediate click, no intervening landing event.
    activate(run.handlers, appLink());
    assert.equal(run.jar.jar[TRANSPORT_COOKIE], accept.distinct_id);
    // Next landing event keeps the same id.
    run.sandbox.liaisonPostHogCapture("landing_cta_clicked", { cta_surface: "hero" });
    const next = run.sent[run.sent.length - 1];
    assert.equal(next.distinct_id, accept.distinct_id);
    assert.equal(next.properties.experiment_arm, arm);
  }
});

test("fresh accept then reload: same stored id, denominator refires under it", () => {
  const first = runBoth({ search: TEST_SEARCH_A });
  first.acceptAll.handlers.click();
  const accept = first.sent.find((e) => e.event === "landing_cookie_action");
  const storedId = first.sandbox.localStorage.data.liaison_posthog_distinct_id;
  assert.equal(storedId, accept.distinct_id);
  const reload = runBoth({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: storedId },
    search: TEST_SEARCH_A,
  });
  const denom = reload.sent.find((e) => e.event === "test_landing_viewed");
  assert.ok(denom, "prior-consent denominator event at load");
  assert.equal(denom.distinct_id, accept.distinct_id);
  activate(reload.handlers, appLink());
  assert.equal(reload.jar.jar[TRANSPORT_COOKIE], accept.distinct_id);
});

test("decline then accept: accept id is the transport id, denominator fires", () => {
  const run = runBoth({ search: TEST_SEARCH_B, pathname: "/calm/", pageVariant: "calm" });
  run.necessaryOnly.handlers.click();
  const decline = run.sent.find(
    (e) => e.event === "landing_cookie_action" && e.properties.action === "necessary_only",
  );
  assert.ok(decline);
  assert.equal(decline.properties.experiment_arm, undefined);
  assert.equal(decline.properties.$utm_source, undefined);
  // Never consented: no consent_withdrawn, nothing to censor.
  assert.equal(run.sent.some((e) => e.event === "consent_withdrawn"), false);
  assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  run.acceptAll.handlers.click();
  const accept = run.sent.find(
    (e) => e.event === "landing_cookie_action" && e.properties.action === "accept_all",
  );
  const denom = run.sent.find((e) => e.event === "test_landing_viewed");
  assert.ok(accept && denom);
  assert.equal(denom.distinct_id, accept.distinct_id);
  assert.equal(denom.properties.experiment_arm, "b");
  activate(run.handlers, appLink());
  assert.equal(run.jar.jar[TRANSPORT_COOKIE], accept.distinct_id);
});

test("accept then decline then re-accept, same load: denominator refires under the new transportable id", () => {
  for (const [search, pathname, pageVariant, arm] of [
    [TEST_SEARCH_A, "/", null, "a"],
    [TEST_SEARCH_B, "/calm/", "calm", "b"],
  ]) {
    // Prior consent: denominator fires at sender load under the
    // stored id.
    const run = runBoth({
      cookies: { liaison_cookie_consent: consentValue(true) },
      localStorageData: { liaison_posthog_distinct_id: LANDING_ID },
      search,
      pathname,
      pageVariant,
    });
    const firstDenom = run.sent.find((e) => e.event === "test_landing_viewed");
    assert.ok(firstDenom, "prior-consent denominator at load");
    assert.equal(firstDenom.distinct_id, LANDING_ID);
    // Decline first emits consent_withdrawn under the old
    // consented id, with arm, post, and block, so the cohort
    // query censors this exposure instead of counting it as a
    // failure beside the re-accept row. Only then is the identity
    // destroyed. The stripped decline count still carries no arm
    // and does not ride the old id.
    run.necessaryOnly.handlers.click();
    const withdrawn = run.sent.filter((e) => e.event === "consent_withdrawn");
    assert.equal(withdrawn.length, 1, "one withdrawal event on decline");
    assert.equal(withdrawn[0].distinct_id, LANDING_ID);
    assert.equal(withdrawn[0].properties.experiment_arm, arm);
    assert.ok(withdrawn[0].properties.experiment_post_id);
    assert.equal(withdrawn[0].properties.experiment_block_id, "b01");
    assert.equal(withdrawn[0].properties.consent_withdrawn, true);
    assert.equal(withdrawn[0].properties.consent_continuity, true);
    assert.ok(!Number.isNaN(Date.parse(withdrawn[0].timestamp)));
    assert.ok(!Number.isNaN(Date.parse(withdrawn[0].properties.withdrawn_at)));
    const declineCount = run.sent.find(
      (e) => e.event === "landing_cookie_action" && e.properties.action === "necessary_only",
    );
    assert.ok(declineCount, "stripped decline count still fires");
    assert.notEqual(declineCount.distinct_id, LANDING_ID);
    assert.equal(declineCount.properties.experiment_arm, undefined);
    assert.equal(declineCount.properties.$utm_source, undefined);
    assert.equal(declineCount.properties.consent_continuity, false);
    const order = run.sent.map((e) => e.event);
    assert.ok(order.indexOf("test_landing_viewed") < order.indexOf("consent_withdrawn"));
    assert.ok(order.indexOf("consent_withdrawn") < order.lastIndexOf("landing_cookie_action"));
    assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
    assert.equal(run.jar.jar[TRANSPORT_COOKIE], undefined);
    // Re-accept in the same load mints a new id. The denominator
    // must refire under it, not stay latched to the destroyed id.
    run.acceptAll.handlers.click();
    const accepts = run.sent.filter(
      (e) => e.event === "landing_cookie_action" && e.properties.action === "accept_all",
    );
    const denoms = run.sent.filter((e) => e.event === "test_landing_viewed");
    assert.equal(accepts.length, 1);
    assert.equal(denoms.length, 2, "denominator refires after decline and re-accept");
    const reacceptId = accepts[0].distinct_id;
    assert.match(reacceptId, LANDING_PATTERN);
    assert.notEqual(reacceptId, LANDING_ID);
    assert.equal(denoms[1].distinct_id, reacceptId);
    assert.equal(denoms[1].properties.experiment_arm, arm);
    assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, reacceptId);
    activate(run.handlers, appLink());
    assert.equal(run.jar.jar[TRANSPORT_COOKIE], reacceptId);
  }
});

test("accept then decline then re-accept, cross load: denominator under the transportable id", () => {
  // Load 1: fresh accept on the arm B test link.
  const first = runBoth({ search: TEST_SEARCH_B, pathname: "/calm/", pageVariant: "calm" });
  first.acceptAll.handlers.click();
  const firstId = first.sandbox.localStorage.data.liaison_posthog_distinct_id;
  assert.match(firstId, LANDING_PATTERN);
  assert.equal(
    first.sent.find((e) => e.event === "test_landing_viewed").distinct_id,
    firstId,
  );
  // Load 2: prior consent, then decline in cookie settings. The
  // stored identity is destroyed.
  const second = runBoth({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: firstId },
    search: TEST_SEARCH_B,
    pathname: "/calm/",
    pageVariant: "calm",
  });
  second.necessaryOnly.handlers.click();
  const withdrawn = second.sent.filter((e) => e.event === "consent_withdrawn");
  assert.equal(withdrawn.length, 1, "cross-load decline censors the first exposure");
  assert.equal(withdrawn[0].distinct_id, firstId);
  assert.equal(withdrawn[0].properties.experiment_arm, "b");
  assert.equal(withdrawn[0].properties.experiment_post_id, "p002");
  assert.equal(withdrawn[0].properties.experiment_block_id, "b01");
  assert.equal(second.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  const declinedCookie = second.jar.jar.liaison_cookie_consent;
  assert.equal(JSON.parse(declinedCookie).continuity, false);
  // Load 3: declined arrival on the same test link, then re-accept.
  // No denominator at load; on accept it fires under the new stored
  // id, which is the transport id at click.
  const third = runBoth({
    cookies: { liaison_cookie_consent: declinedCookie },
    search: TEST_SEARCH_B,
    pathname: "/calm/",
    pageVariant: "calm",
  });
  assert.equal(third.sent.some((e) => e.event === "test_landing_viewed"), false);
  third.acceptAll.handlers.click();
  const accept = third.sent.find(
    (e) => e.event === "landing_cookie_action" && e.properties.action === "accept_all",
  );
  const denom = third.sent.find((e) => e.event === "test_landing_viewed");
  assert.ok(accept && denom);
  assert.notEqual(accept.distinct_id, firstId);
  assert.equal(denom.distinct_id, accept.distinct_id);
  assert.equal(denom.properties.experiment_arm, "b");
  assert.equal(third.sandbox.localStorage.data.liaison_posthog_distinct_id, accept.distinct_id);
  activate(third.handlers, appLink());
  assert.equal(third.jar.jar[TRANSPORT_COOKIE], accept.distinct_id);
});

test("denominator symmetry: mismatch, organic, direct, and decline fire no denominator event", () => {
  const cases = [
    // arm B UTMs on homepage: mismatch
    { search: TEST_SEARCH_B, pathname: "/", pageVariant: null },
    // arm A UTMs on /calm/: mismatch
    { search: TEST_SEARCH_A, pathname: "/calm/", pageVariant: "calm" },
    // organic homepage, prior consent
    { search: "", pathname: "/", pageVariant: null },
    // direct /calm/ without test UTMs, prior consent
    { search: "", pathname: "/calm/", pageVariant: "calm" },
    // stripped post identity
    {
      search: "?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_a",
      pathname: "/",
      pageVariant: null,
    },
  ];
  for (const c of cases) {
    const run = runBoth({
      cookies: { liaison_cookie_consent: consentValue(true) },
      ...c,
    });
    assert.equal(
      run.sent.some((e) => e.event === "test_landing_viewed"),
      false,
      JSON.stringify(c),
    );
    assert.equal(
      run.sent.some((e) => e.properties.experiment_arm),
      false,
      JSON.stringify(c),
    );
  }
  const declined = runBoth({ search: TEST_SEARCH_A });
  declined.necessaryOnly.handlers.click();
  assert.equal(declined.sent.some((e) => e.event === "test_landing_viewed"), false);
  assert.equal(declined.sent.some((e) => e.event === "consent_withdrawn"), false);
});

test("fresh accept then decline: withdrawal censors the denominator id, no second row", () => {
  for (const [search, pathname, pageVariant, arm] of [
    [TEST_SEARCH_A, "/", null, "a"],
    [TEST_SEARCH_B, "/calm/", "calm", "b"],
  ]) {
    const run = runBoth({ search, pathname, pageVariant });
    run.acceptAll.handlers.click();
    const denom = run.sent.find((e) => e.event === "test_landing_viewed");
    assert.ok(denom, "denominator on fresh accept");
    run.necessaryOnly.handlers.click();
    const withdrawn = run.sent.filter((e) => e.event === "consent_withdrawn");
    assert.equal(withdrawn.length, 1, "accept then decline emits one withdrawal");
    assert.equal(withdrawn[0].distinct_id, denom.distinct_id);
    assert.equal(withdrawn[0].properties.experiment_arm, arm);
    assert.equal(withdrawn[0].properties.experiment_block_id, "b01");
    assert.ok(withdrawn[0].properties.experiment_post_id);
    // Identity destroyed after the censoring event, decline count
    // stripped, and no new denominator row for the same human.
    assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
    assert.equal(run.jar.jar[TRANSPORT_COOKIE], undefined);
    assert.equal(run.sent.filter((e) => e.event === "test_landing_viewed").length, 1);
    const declineCount = run.sent.find(
      (e) => e.event === "landing_cookie_action" && e.properties.action === "necessary_only",
    );
    assert.ok(declineCount);
    assert.notEqual(declineCount.distinct_id, denom.distinct_id);
    assert.equal(declineCount.properties.experiment_arm, undefined);
    // Declining again emits no second withdrawal: consent is
    // already withdrawn and the identity is already gone.
    run.necessaryOnly.handlers.click();
    assert.equal(run.sent.filter((e) => e.event === "consent_withdrawn").length, 1);
  }
});

test("prior consent decline on a non-qualifying page: withdrawal carries stored experiment identity", () => {
  const run = runBoth({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: {
      liaison_posthog_distinct_id: LANDING_ID,
      lk_deeplink: JSON.stringify({
        utm_campaign: "calm_test_2026_12",
        experiment_arm: "b",
        experiment_post_id: "p002",
        experiment_block_id: "b01",
      }),
    },
    search: "",
    pathname: "/",
  });
  assert.equal(run.sent.some((e) => e.event === "test_landing_viewed"), false);
  run.necessaryOnly.handlers.click();
  const withdrawn = run.sent.filter((e) => e.event === "consent_withdrawn");
  assert.equal(withdrawn.length, 1);
  assert.equal(withdrawn[0].distinct_id, LANDING_ID);
  assert.equal(withdrawn[0].properties.experiment_arm, "b");
  assert.equal(withdrawn[0].properties.experiment_post_id, "p002");
  assert.equal(withdrawn[0].properties.experiment_block_id, "b01");
  assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  assert.equal(run.sandbox.localStorage.data.lk_deeplink, undefined);
});

test("stale exp2 and hero props suppressed on test-link events, both arms", () => {
  for (const [search, pathname, pageVariant] of [
    [TEST_SEARCH_A, "/", null],
    [TEST_SEARCH_B, "/calm/", "calm"],
    [TEST_SEARCH_B, "/", null], // mismatch still suppresses
  ]) {
    const { sandbox, sent } = runLandingSender({
      cookies: { liaison_cookie_consent: consentValue(true) },
      search,
      pathname,
      pageVariant,
      href: `https://liaisonreply.com${pathname}${search}`,
      localStorageData: {
        liaison_exp2_variant: "B",
        liaison_hero_variant: "B",
      },
      windowVariants: { __exp2Variant: "B", __heroVariant: "B" },
    });
    sandbox.liaisonPostHogCapture("landing_cta_clicked", {
      hero_variant: "B",
      exp2_variant: "B",
    });
    for (const key of ["liaison_exp2_variant", "liaison_hero_variant"]) {
      assert.equal(sandbox.localStorage.reads.includes(key), false, key);
    }
    for (const event of sent) {
      assert.equal(event.properties.exp2_variant, undefined, event.event);
      assert.equal(event.properties.hero_variant, undefined, event.event);
    }
  }
});

test("pre-consent sender: only stripped page and decline counts, no other events", () => {
  const { sandbox, sent } = runLandingSender({
    search: TEST_SEARCH_A,
    href: `https://liaisonreply.com/${TEST_SEARCH_A}`,
    referrer: "https://example.com/from?ref=secret",
  });
  sandbox.liaisonPostHogCapture("landing_cta_clicked", { cta_surface: "hero" });
  sandbox.liaisonPostHogCapture("landing_scroll_depth", { scroll_quartile: 50 });
  sandbox.liaisonPostHogCapture("$pageleave", {});
  sandbox.liaisonPostHogCapture("landing_cookie_action", { action: "necessary_only" });
  assert.deepEqual(sent.map((e) => e.event), ["$pageview", "landing_cookie_action"]);
  for (const event of sent) {
    assert.equal(event.properties.$utm_source, undefined);
    assert.equal(event.properties.experiment_arm, undefined);
    assert.equal(event.properties.$referrer, undefined);
    assert.equal(event.properties.$referring_domain, undefined);
    assert.equal(event.properties.$current_url, "https://liaisonreply.com/");
    assert.equal(event.properties.consent_continuity, false);
  }
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
});

// --- Remediation3 (checker FAIL 14.8): cookies.html decline ---
// cookies.html loads site.js without landing-posthog.js, so the
// sender was absent and decline destroyed the identity with no
// consent_withdrawn. site.js alone must beacon the withdrawal
// under the old id before clearing, and never for a
// never-consented visitor.
test("site.js alone, prior consent, stored experiment identity: one withdrawal beacon under old id before clear", () => {
  const run = runSite({
    senderAbsent: true,
    pathname: "/cookies.html",
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: {
      liaison_posthog_distinct_id: LANDING_ID,
      lk_deeplink: JSON.stringify({
        utm_campaign: "calm_test_2026_12",
        experiment_arm: "b",
        experiment_post_id: "p002",
        experiment_block_id: "b01",
      }),
    },
  });
  assert.equal(run.sandbox.liaisonPostHogCapture, undefined);
  run.necessaryOnly.handlers.click();
  const withdrawn = run.beacons.filter(
    (b) => b.payload.event === "consent_withdrawn",
  );
  assert.equal(withdrawn.length, 1, "exactly one withdrawal beacon");
  assert.equal(withdrawn[0].transport, "beacon");
  assert.equal(withdrawn[0].url, "https://us.i.posthog.com/capture/");
  assert.equal(withdrawn[0].payload.distinct_id, LANDING_ID);
  assert.ok(withdrawn[0].payload.api_key, "public project key present");
  assert.equal(withdrawn[0].payload.properties.experiment_arm, "b");
  assert.equal(withdrawn[0].payload.properties.experiment_post_id, "p002");
  assert.equal(withdrawn[0].payload.properties.experiment_block_id, "b01");
  assert.equal(withdrawn[0].payload.properties.consent_withdrawn, true);
  assert.equal(withdrawn[0].payload.properties.$process_person_profile, false);
  assert.ok(withdrawn[0].payload.timestamp);
  // Sent before the clear: identity, stored attribution, and the
  // granted consent cookie were all still in place at send time.
  assert.equal(withdrawn[0].storedIdAtSend, LANDING_ID);
  assert.ok(withdrawn[0].storedAttributionAtSend);
  assert.equal(JSON.parse(withdrawn[0].consentAtSend).continuity, true);
  // And destroyed after.
  assert.equal(run.sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  assert.equal(run.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(JSON.parse(run.jar.jar.liaison_cookie_consent).continuity, false);
  // Declining again sends no second withdrawal.
  run.necessaryOnly.handlers.click();
  assert.equal(
    run.beacons.filter((b) => b.payload.event === "consent_withdrawn").length,
    1,
  );
});

test("site.js alone, never consented: decline sends no withdrawal beacon", () => {
  for (const cookies of [{}, { liaison_cookie_consent: consentValue(false) }]) {
    const run = runSite({
      senderAbsent: true,
      pathname: "/cookies.html",
      cookies,
      localStorageData: {
        // Stale stored identity must not be read into a withdrawal
        // for a visitor who never granted consent in the cookie.
        liaison_posthog_distinct_id: LANDING_ID,
        lk_deeplink: JSON.stringify({
          experiment_arm: "a",
          experiment_post_id: "p001",
          experiment_block_id: "b01",
        }),
      },
    });
    run.necessaryOnly.handlers.click();
    assert.equal(
      run.beacons.filter((b) => b.payload.event === "consent_withdrawn").length,
      0,
      JSON.stringify(cookies),
    );
  }
});

test("cookies.html loads site.js and its decline controls reach the beacon path", () => {
  const cookiesHtml = read("cookies.html");
  assert.match(cookiesHtml, /<script src="\.\/site\.js"><\/script>/);
  assert.match(cookiesHtml, /data-cookie-action="necessary-only"/);
});
