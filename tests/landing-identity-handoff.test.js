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
    get length() {
      return Object.keys(data).length;
    },
    key: (index) => Object.keys(data)[index] ?? null,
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
      // Size-enforcing jar, round 13: browsers drop a cookie
      // whose name plus encoded value exceeds 4096 bytes.
      const expiredEarly =
        attrs.some((attr) => /^expires=Thu, 01 Jan 1970/i.test(attr)) ||
        attrs.some((attr) => /^max-age=0$/i.test(attr));
      if (!expiredEarly && value !== "" &&
          name.length + 1 + pair.slice(eq + 1).length > 4096) {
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
function runSite({ localStorageData = {}, sessionStorageData = {}, cookies = {}, ctaLinks = [], appLinks = [], dataAppLinks = [], sessionLinks = [], search = "", rejectDomainCookies = false, hostname = "liaisonreply.com", windowVariants = {}, referrer = "" } = {}) {
  const handlers = {};
  const windowHandlers = {};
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
    "a[href]": appLinks,
  };
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(sessionStorageData),
    addEventListener: (type, fn) => {
      windowHandlers[type] = fn;
    },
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
      referrer,
      visibilityState: "visible",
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
  return { sandbox, handlers, windowHandlers, jar, tracked, gtagCalls, necessaryOnly, acceptAll };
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
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
  });
  const href = "https://app.liaisonreply.com/auth/register?utm_source=test";
  const link = fakeElement({ href });
  const before = Date.now();
  activate(handlers, link);
  // Non-vacuity: removing the transport cookie write fails these.
  assert.deepEqual(JSON.parse(jar.jar[TRANSPORT_COOKIE]), { id: LANDING_ID, consent_epoch: "epoch-1" });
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
      localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
    });
  const link = () => fakeElement({ href: "https://app.liaisonreply.com/chat" });

  const middle = setup();
  activate(middle.handlers, link(), "auxclick", 1);
  assert.deepEqual(JSON.parse(middle.jar.jar[TRANSPORT_COOKIE]), { id: LANDING_ID, consent_epoch: "epoch-1" });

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
      liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1",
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
      liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1",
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
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
  });
  const link = fakeElement({ href: "https://app.liaisonreply.com/chat" });
  activate(handlers, link);
  assert.deepEqual(JSON.parse(jar.jar[TRANSPORT_COOKIE]), { id: LANDING_ID, consent_epoch: "epoch-1" });
  // The shared root domain cookie now says declined, as if changed on www.
  jar.seed("liaison_cookie_consent", consentValue(false, "epoch-2"), ".liaisonreply.com");
  activate(handlers, link);
  assert.equal(jar.jar[TRANSPORT_COOKIE], undefined);
});

test("lookalike origins never transport and are never rewritten", () => {
  const { handlers, jar } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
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
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
  });
  const link = fakeElement({
    href: `https://app.liaisonreply.com/auth/register?landing_distinct_id=${OTHER_LANDING_ID}&utm_source=test`,
  });
  activate(handlers, link);
  assert.deepEqual(JSON.parse(jar.jar[TRANSPORT_COOKIE]), { id: LANDING_ID, consent_epoch: "epoch-1" });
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
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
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
    localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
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
      localStorageData: { liaison_posthog_distinct_id: LANDING_ID, liaison_posthog_distinct_id_epoch: "epoch-1" },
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

test("declined drops session id, absent keeps in-memory per load only", () => {
  const declinedRun = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false) },
  });
  declinedRun.sent.forEach((e) =>
    assert.equal(e.properties.$session_id, undefined),
  );
  for (const cookies of [{}]) {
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
  for (const [cookies, expectedReferrer] of [
    [{ liaison_cookie_consent: consentValue(false) }, undefined],
    [{}, "https://example.com"],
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
    // Round 10: a decliner sends no referrer at all; absent
    // consent keeps the origin-only referrer.
    assert.equal(pageview.properties.$referrer, expectedReferrer);
    assert.equal(pageview.properties.$utm_source, undefined);
    const serialized = JSON.stringify(sent);
    assert.equal(serialized.includes("secret"), false);
    assert.equal(serialized.includes("ref_id"), false);
  }
});

test("granted: session id stored, URL attribution, referrer origin, and UTM kept", () => {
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
    "https://liaisonreply.com/pricing?utm_source=campaign",
  );
  assert.equal(
    pageview.properties.$referrer,
    "https://example.com",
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
      assert.equal(events[0].destination_path, "/auth/register", eventName);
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
  // Round 4: base href attribution with no epoch strips and is
  // never minted one; granted destination strips functional
  // carriers including context, prefill, and billing.
  for (const stripped of [
    "utm_source=secret-source",
    "ref_id=secret-ref",
    "scenario_id=secret-scenario",
    "context=secret-context",
    "billing_interval=year",
  ]) {
    assert.equal(event.destination_path.includes(stripped), false, stripped);
  }
  assert.equal(event.billing_interval, "year");
  assert.equal(event.destination_path.includes("secret-prefill"), false);
  assert.equal(event.destination_path.includes("secret-fragment"), false);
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
    destination_path: "/auth/register",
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
  // Granted destination: no-epoch attribution strips, functional
  // context, prefill, and billing strip always.
  assert.equal(
    grantedGa.destination_path,
    "https://app.liaisonreply.com/auth/register",
  );
  const grantedPostHog = granted.tracked.find(
    (entry) => entry.eventName === "landing_cta_clicked",
  );
  assert.equal(grantedPostHog.payload.destination_path, grantedGa.destination_path);
  assert.equal(declinedPostHog.payload.destination_path, "/auth/register");
  assert.equal(declinedPostHog.payload.scenario_id, undefined);
  assert.equal(declinedPostHog.payload.billing_interval, undefined);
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
      liaison_exp2_variant_epoch: "epoch-1",
      liaison_hero_variant: "A",
      liaison_hero_variant_epoch: "epoch-1",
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
  // Declined load cleared this load: same-load re-grant stays
  // denied for GA until the next load.
  declined.acceptAll.handlers.click();
  assert.deepEqual(urlPassthroughSets(declined.gtagCalls), [false]);
  declined.necessaryOnly.handlers.click();
  assert.deepEqual(urlPassthroughSets(declined.gtagCalls), [false]);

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
  const stored = JSON.stringify({ utm_source: "x", ref_id: "cancel-plans-text", consent_epoch: "epoch-1" });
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

test("round3 old link replay after decline and regrant does not resurrect on reload", () => {
  const search = "?utm_source=old&utm_medium=email&utm_campaign=spring&ref_id=ref-old&scenario_id=difficult-boss&scenario_surface=landing";
  const first = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search,
    appLinks: [fakeElement({ href: "https://app.liaisonreply.com/auth/register" })],
  });
  first.necessaryOnly.handlers.click();
  const tombstone = first.sandbox.localStorage.data.liaison_attribution_cleared;
  assert.ok(tombstone);
  const replayLink = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  const replay = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-3"),
      liaison_attribution_cleared: tombstone,
    },
    localStorageData: { liaison_attribution_cleared: tombstone },
    search,
    appLinks: [replayLink],
  });
  assert.doesNotMatch(replayLink.attrs.href, /utm_|ref_id|scenario/);
  assert.equal(replay.sandbox.localStorage.data.lk_deeplink, undefined);
  const freshLink = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-3"),
      liaison_attribution_cleared: tombstone,
    },
    localStorageData: { liaison_attribution_cleared: tombstone },
    search: "?utm_source=fresh&utm_medium=email&utm_campaign=summer",
    appLinks: [freshLink],
  });
  assert.match(freshLink.attrs.href, /utm_source=fresh/);
  // Field-level tombstone: utm_medium=email is identical to the
  // cleared field and strips, changed fields capture fresh.
  assert.doesNotMatch(freshLink.attrs.href, /utm_medium/);
  assert.match(freshLink.attrs.href, /utm_campaign=summer/);
  assert.match(freshLink.attrs.href, /consent_epoch=epoch-3/);
});

test("round7 epoch-bound single copy adopts, legacy no-epoch copy is rejected", () => {
  const stored = JSON.stringify({ utm_source: "x", utm_medium: "m", consent_epoch: "epoch-1" });
  for (const setup of [
    { localStorageData: { lk_deeplink: stored } },
    { cookies: { liaison_cookie_consent: consentValue(true), lk_deeplink: stored } },
  ]) {
    const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
    const run = runSite({
      cookies: { liaison_cookie_consent: consentValue(true), ...(setup.cookies || {}) },
      localStorageData: setup.localStorageData || {},
      appLinks: [link],
    });
    // Cross-origin single copy reconciles: href decorates and
    // both copies exist after adoption, with no tombstone poison.
    assert.match(link.attrs.href, /utm_source=x/);
    assert.ok(run.sandbox.localStorage.data.lk_deeplink);
    assert.ok(run.jar.jar.lk_deeplink);
    assert.equal(run.sandbox.localStorage.data.liaison_attribution_cleared, undefined);
  }
  const legacyLink = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  const legacy = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: JSON.stringify({ utm_source: "x" }),
    },
    localStorageData: { lk_deeplink: JSON.stringify({ utm_source: "x" }) },
    appLinks: [legacyLink],
  });
  assert.doesNotMatch(legacyLink.attrs.href, /utm_source/);
  assert.equal(legacy.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(legacy.jar.jar.lk_deeplink, undefined);
});

test("round3 plain app link data-scenario is uniform and cross-tab decline strips it", () => {
  const declinedLink = fakeElement({
    href: "https://app.liaisonreply.com/chat",
    "data-scenario-id": "difficult-boss",
    "data-scenario-surface": "landing",
    "data-prefill-message": "Hello",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    appLinks: [declinedLink],
  });
  assert.doesNotMatch(declinedLink.attrs.href, /scenario_id|scenario_surface/);
  assert.match(declinedLink.attrs.href, /prefill_message=Hello/);

  const grantedLink = fakeElement({
    href: "https://app.liaisonreply.com/chat",
    "data-scenario-id": "difficult-boss",
    "data-scenario-surface": "landing",
  });
  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    appLinks: [grantedLink],
  });
  assert.match(grantedLink.attrs.href, /scenario_id=difficult-boss/);
  assert.match(grantedLink.attrs.href, /consent_epoch=epoch-1/);
  granted.jar.seed("liaison_cookie_consent", consentValue(false, "epoch-2"), ".liaisonreply.com");
  granted.windowHandlers.storage({ key: "liaison_cookie_consent" });
  assert.doesNotMatch(grantedLink.attrs.href, /scenario_id|scenario_surface|consent_epoch/);
});

test("round3 demo CTA analytics gates scenario and context for decliners", () => {
  for (const [consent, shouldInclude] of [[false, false], [true, true]]) {
    const cta = fakeElement({
      href: "https://app.liaisonreply.com/chat?scenario_id=difficult-boss&billing_interval=year",
      "data-cta-surface": "demo",
      "data-demo-prefill-cta": "true",
      "data-context": "client",
      "data-scenario-id": "difficult-boss",
      "data-scenario-surface": "demo",
      "data-prefill-intent": "Set a boundary",
      textContent: "Try",
    });
    const { tracked, gtagCalls } = runSite({
      cookies: { liaison_cookie_consent: consentValue(consent) },
      ctaLinks: [cta],
    });
    cta.handlers.click();
    const event = tracked.find((entry) => entry.eventName === "landing_demo_prefill_cta_clicked");
    assert.ok(event);
    assert.equal(Boolean(event.payload.scenario_id), shouldInclude);
    assert.equal(Boolean(event.payload.context), shouldInclude);
    const ga = gaEvents(gtagCalls, "landing_demo_prefill_cta_clicked")[0];
    assert.equal(Boolean(ga.scenario_id), shouldInclude);
    assert.equal(Boolean(ga.context), shouldInclude);
  }
});

test("round3 decline clears complete identity inventory and writes tombstone", () => {
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: JSON.stringify({ utm_source: "x", consent_epoch: "epoch-1" }),
      liaison_auth_hint: "1",
      liaison_deep_link_conduit: JSON.stringify({ utm_source: "x", prefill_message: "hi" }),
      [TRANSPORT_COOKIE]: JSON.stringify({ id: LANDING_ID, consent_epoch: "epoch-1" }),
      _ga_CUSTOM: "ga",
    },
    localStorageData: {
      lk_deeplink: JSON.stringify({ utm_source: "x", consent_epoch: "epoch-1" }),
      liaison_auth_hint: "1",
      liaison_auth_hint_epoch: "epoch-1",
      "liaison.deep-link-conduit": JSON.stringify({ utm_source: "x", prefill_message: "hi" }),
      liaison_posthog_distinct_id: LANDING_ID,
      liaison_posthog_distinct_id_epoch: "epoch-1",
      liaison_exp2_variant: "B",
      liaison_exp2_variant_epoch: "epoch-1",
      liaison_hero_variant: "A",
      liaison_hero_variant_epoch: "epoch-1",
      ph_example: "x",
    },
    sessionStorageData: { liaison_posthog_session: JSON.stringify({ id: "s", consent_epoch: "epoch-1" }) },
    search: "?utm_source=x",
    windowVariants: { __heroVariant: "A", __exp2Variant: "B" },
  });
  run.necessaryOnly.handlers.click();
  for (const key of [
    "lk_deeplink", "liaison_auth_hint", "liaison_auth_hint_epoch",
    "liaison.deep-link-conduit", "liaison_posthog_distinct_id",
    "liaison_posthog_distinct_id_epoch", "liaison_exp2_variant",
    "liaison_hero_variant", "ph_example",
  ]) {
    assert.equal(run.sandbox.localStorage.data[key], undefined, key);
  }
  assert.equal(run.sandbox.sessionStorage.data.liaison_posthog_session, undefined);
  assert.equal(run.sandbox.__heroVariant, undefined);
  assert.equal(run.sandbox.__exp2Variant, undefined);
  assert.equal(run.jar.jar.lk_deeplink, undefined);
  assert.equal(run.jar.jar.liaison_deep_link_conduit, undefined);
  assert.equal(run.jar.jar[TRANSPORT_COOKIE], undefined);
  assert.equal(run.jar.jar._ga_CUSTOM, undefined);
  assert.ok(run.sandbox.localStorage.data.liaison_attribution_cleared);
  assert.ok(run.jar.jar.liaison_attribution_cleared);
});

test("round3 consent write that cannot be read back fails closed", () => {
  const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  const run = runSite({
    rejectDomainCookies: true,
    hostname: "liaisonreply.com",
    search: "?utm_source=x&utm_medium=m&utm_campaign=c",
    appLinks: [link],
  });
  run.acceptAll.handlers.click();
  assert.doesNotMatch(link.attrs.href, /utm_/);
  assert.equal(run.sandbox.localStorage.data.lk_deeplink, undefined);
});

test("round3 distinct id and transport reject epoch mismatch", () => {
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-2") },
    localStorageData: {
      liaison_posthog_distinct_id: LANDING_ID,
      liaison_posthog_distinct_id_epoch: "epoch-1",
    },
  });
  const pageview = sender.sent.find((e) => e.event === "$pageview");
  assert.match(pageview.distinct_id, LANDING_PATTERN);
  assert.notEqual(pageview.distinct_id, LANDING_ID);
  assert.equal(sender.sandbox.localStorage.data.liaison_posthog_distinct_id_epoch, "epoch-2");

  const link = fakeElement({ href: "https://app.liaisonreply.com/chat" });
  const site = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-2") },
    localStorageData: {
      liaison_posthog_distinct_id: LANDING_ID,
      liaison_posthog_distinct_id_epoch: "epoch-1",
    },
  });
  activate(site.handlers, link);
  assert.equal(site.jar.jar[TRANSPORT_COOKIE], undefined);
});

test("round3 medium campaign and referrer origin capture and decorate", () => {
  const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "?utm_source=s&utm_medium=m&utm_campaign=c&ref_id=r&scenario_id=difficult-boss&scenario_surface=landing",
    referrer: "https://example.com/private/path?secret=1",
    appLinks: [link],
  });
  const stored = JSON.parse(run.sandbox.localStorage.data.lk_deeplink);
  assert.equal(stored.utm_medium, "m");
  assert.equal(stored.utm_campaign, "c");
  assert.equal(stored.document_referrer, "https://example.com");
  assert.equal(stored.consent_epoch, "epoch-1");
  assert.match(link.attrs.href, /utm_medium=m/);
  assert.match(link.attrs.href, /utm_campaign=c/);
  assert.match(link.attrs.href, /document_referrer=https%3A%2F%2Fexample\.com/);
});

test("round4 same-load decline and regrant sender strips query utm url referrer", () => {
  const { sent } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-2") },
    href: "https://liaisonreply.com/pricing?utm_source=old&utm_term=t&ref_id=r",
    search: "?utm_source=old&utm_term=t&ref_id=r",
    referrer: "https://example.com/from?utm_source=old",
    windowVariants: { __liaisonAttributionClearedThisLoad: true },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.equal(pageview.properties.$utm_source, undefined);
  assert.equal(pageview.properties.$utm_term, undefined);
  assert.equal(pageview.properties.$current_url, "https://liaisonreply.com/pricing");
  // Round 10: cleared this load sends no referrer.
  assert.equal(pageview.properties.$referrer, undefined);
  assert.equal(JSON.stringify(sent).includes("old"), false);
});

test("round4 allowlist both senders drops unknown click distinct epoch embedded", () => {
  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
  });
  granted.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "hero",
    unknown_key: "x",
    gclid: "click",
    distinct_id: "person",
    $session_id: "sess",
    consent_epoch: "epoch-1",
    landing_distinct_id: "lr_landing_x",
    prefill_message: "secret",
    destination_path:
      "https://app.liaisonreply.com/chat?utm_source=a&consent_epoch=epoch-1&prefill_intent=i&prefill_tone=t&context=c&gclid=g",
    note: "https://example.com/?utm_source=embedded",
  });
  const ga = gaEvents(granted.gtagCalls, "landing_cta_clicked")[0];
  assert.equal(ga.unknown_key, undefined);
  assert.equal(ga.gclid, undefined);
  assert.equal(ga.distinct_id, undefined);
  assert.equal(ga.consent_epoch, undefined);
  assert.equal(ga.prefill_message, undefined);
  assert.equal(ga.note, undefined);
  assert.match(ga.destination_path, /utm_source=a/);
  assert.doesNotMatch(ga.destination_path, /prefill|context|gclid|consent_epoch/);
  const posthog = granted.tracked.find((e) => e.eventName === "landing_cta_clicked");
  assert.deepEqual(
    JSON.parse(JSON.stringify(posthog.payload)),
    JSON.parse(JSON.stringify({ ...ga, transport_type: undefined })),
  );
});

test("round4 multi-entry tombstone divergent carriers term content legacy prefill", () => {
  const first = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      lk_deeplink: JSON.stringify({
        utm_source: "cookie-source", utm_term: "cookie-term",
        consent_epoch: "epoch-1",
      }),
      liaison_deep_link_conduit: JSON.stringify({
        utm_content: "app-content", prefill: "legacy words",
        consent_epoch: "epoch-1",
      }),
    },
    localStorageData: {
      lk_deeplink: JSON.stringify({
        utm_source: "local-source", utm_content: "local-content",
        consent_epoch: "epoch-1",
      }),
    },
    search: "?utm_source=query-source&utm_term=query-term&prefill=legacy%20words",
  });
  first.necessaryOnly.handlers.click();
  const tombstoneRaw = first.sandbox.localStorage.data.liaison_attribution_cleared;
  const tombstone = JSON.parse(tombstoneRaw);
  assert.ok(Object.keys(tombstone.fieldHashes).length >= 3, "divergent carriers merge field hashes");
  const link = fakeElement({ href: "https://app.liaisonreply.com/chat" });
  runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-2"),
      liaison_attribution_cleared: tombstoneRaw,
    },
    localStorageData: { liaison_attribution_cleared: tombstoneRaw },
    search:
      "?utm_source=local-source&utm_term=fresh-term&utm_content=app-content&prefill_message=legacy%20words&prefill_intent=fresh-intent",
    appLinks: [link],
  });
  assert.doesNotMatch(link.attrs.href, /local-source|app-content|legacy/);
  assert.match(link.attrs.href, /utm_term=fresh-term/);
});

test("round4 buildAppUrl path query click ids and no-epoch attribution strip", () => {
  const link = fakeElement({
    "data-app-link": "",
    "data-auth-path":
      "/auth/register?utm_source=path&gclid=click&fbclid=click&consent_epoch=epoch-9&prefill_intent=keep",
    textContent: "Start",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    dataAppLinks: [link],
  });
  assert.doesNotMatch(link.attrs.href, /utm_source|gclid|fbclid|epoch-9/);
  assert.doesNotMatch(link.attrs.href, /prefill_intent/);
});

test("round4 atomic query over stored does not inherit stored fields", () => {
  const stored = JSON.stringify({
    utm_source: "stored", utm_medium: "email", ref_id: "stored-ref",
    consent_epoch: "epoch-1",
  });
  const link = fakeElement({ href: "https://app.liaisonreply.com/auth/register" });
  runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search: "?utm_campaign=fresh-campaign&billing_interval=year",
    appLinks: [link],
  });
  assert.match(link.attrs.href, /utm_campaign=fresh-campaign/);
  assert.doesNotMatch(link.attrs.href, /utm_source=stored|utm_medium|stored-ref/);
});

test("round4 variant and distinct record divergence attach nothing stale", () => {
  const { sent, sandbox } = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    localStorageData: {
      liaison_exp2_variant: "A",
      liaison_exp2_variant_epoch: "epoch-1",
      liaison_posthog_distinct_id: LANDING_ID,
      liaison_posthog_distinct_id_epoch: "epoch-1",
      liaison_posthog_distinct_record: JSON.stringify({
        id: OTHER_LANDING_ID, epoch: "epoch-1",
      }),
    },
    windowVariants: { __exp2Variant: "B" },
  });
  const pageview = sent.find((e) => e.event === "$pageview");
  assert.equal(pageview.properties.exp2_variant, undefined);
  assert.notEqual(pageview.distinct_id, LANDING_ID);
  assert.notEqual(
    sandbox.localStorage.data.liaison_posthog_distinct_id,
    LANDING_ID,
  );
});


test("round5 lookalike host plain link never hydrates", () => {
  const evil = fakeElement({
    href: "https://app.liaisonreply.com.evil.example/auth/register",
    "data-scenario-id": "difficult-boss",
  });
  const good = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "?utm_source=x",
    appLinks: [evil, good],
  });
  assert.equal(evil.attrs.href, "https://app.liaisonreply.com.evil.example/auth/register");
  assert.match(good.attrs.href, /utm_source=x/);
});

test("round5 GA and Clarity cleared this load stays denied after regrant", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "?utm_source=x",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  assert.deepEqual(urlPassthroughSets(run.gtagCalls), [true, false]);
  const consentUpdates = run.gtagCalls.filter((args) => args[0] === "consent");
  assert.equal(consentUpdates.at(-1)[2].analytics_storage, "denied");
});

test("round5 tombstone junk clears cannot evict real and dedupes canonical", () => {
  const first = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=real-source&utm_medium=email",
  });
  first.necessaryOnly.handlers.click();
  let tombstoneRaw = first.sandbox.localStorage.data.liaison_attribution_cleared;
  // Twenty junk clears in fresh loads sharing the tombstone.
  for (let i = 0; i < 20; i += 1) {
    const junk = runSite({
      cookies: {
        liaison_cookie_consent: consentValue(true, `epoch-junk-${i}`),
        liaison_attribution_cleared: tombstoneRaw,
      },
      localStorageData: { liaison_attribution_cleared: tombstoneRaw },
      search: `?utm_source=junk-${i}&utm_campaign=junk-campaign-${i}&ref_id=junk-ref-${i}`,
    });
    junk.necessaryOnly.handlers.click();
    tombstoneRaw = junk.sandbox.localStorage.data.liaison_attribution_cleared;
  }
  const tombstone = JSON.parse(tombstoneRaw);
  const totalHashes = Object.values(tombstone.fieldHashes)
    .reduce((sum, list) => sum + list.length, 0);
  assert.ok(totalHashes <= 1024);
  const link = fakeElement({ href: "https://app.liaisonreply.com/chat" });
  const replay = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-2"),
      liaison_attribution_cleared: tombstoneRaw,
    },
    localStorageData: { liaison_attribution_cleared: tombstoneRaw },
    search: "?utm_source=real-source&utm_medium=fresh-medium",
    appLinks: [link],
  });
  assert.doesNotMatch(link.attrs.href, /real-source/);
  assert.match(link.attrs.href, /utm_medium=fresh-medium/);
  replay.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    utm_source: "real-source",
    utm_medium: "fresh-medium",
    referring_domain: "https://example.com/path",
    cta_label: "utm_source%3Dreal-source and %75tm_medium%3Demail",
  });
  const ga = gaEvents(replay.gtagCalls, "landing_cta_clicked")[0];
  assert.equal(ga.utm_source, undefined);
  assert.equal(ga.utm_medium, "fresh-medium");
  assert.equal(ga.referring_domain, "example.com");
  // Round 10: glued tombstone text strips the whole prop.
  assert.equal(ga.cta_label, undefined);
});

test("round5 sender direct props epoch variant and referring domain gates", () => {
  const declined = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false) },
    referrer: "https://example.com/from?x=1",
  });
  const pageview = declined.sent.find((e) => e.event === "$pageview");
  // Round 10: decliner referrer drops whole.
  assert.equal(pageview.properties.$referrer, undefined);
  assert.equal(pageview.properties.$referring_domain, undefined);
  declined.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    utm_source: "x",
    referring_domain: "example.com",
    hero_variant: "B",
    cta_label: "utm_source=x",
  });
  const declinedEvent = declined.sent.at(-1);
  assert.equal(declinedEvent.properties.utm_source, undefined);
  assert.equal(declinedEvent.properties.referring_domain, undefined);
  assert.equal(declinedEvent.properties.hero_variant, undefined);
  assert.doesNotMatch(declinedEvent.properties.cta_label, /utm_source=x/);

  const granted = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    referrer: "about:client",
  });
  granted.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    utm_source: "stale",
    consent_epoch: "epoch-old",
    document_referrer: "about:client",
  });
  const grantedEvent = granted.sent.at(-1);
  assert.equal(grantedEvent.properties.utm_source, undefined);
  assert.equal(grantedEvent.properties.document_referrer, undefined);
  assert.equal(grantedEvent.properties.$referrer, undefined);
});

test("round5 decline deletes ph cookies and encoded dataLayer entries", () => {
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      ph_example: "abc",
      _ga: "ga",
    },
    search: "?utm_source=x",
  });
  run.sandbox.dataLayer = [
    { event: "x", label: "utm_source%3Dsecret" },
    { event: "y", label: "%75tm_medium%3Demail" },
    { event: "keep", label: "plain" },
  ];
  run.necessaryOnly.handlers.click();
  assert.equal(run.jar.jar.ph_example, undefined);
  assert.equal(run.jar.jar._ga, undefined);
  // Round 10: queued GTM object events purge on a consent
  // decision like queued gtag events; nothing replays.
  assert.deepEqual(
    JSON.parse(JSON.stringify(run.sandbox.dataLayer)),
    [],
  );
});

test("round5 billing does not forward for decliner", () => {
  const link = fakeElement({
    "data-app-link": "",
    "data-auth-path": "/auth/register",
    "data-billing-interval": "year",
    textContent: "Start",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    dataAppLinks: [link],
  });
  assert.doesNotMatch(link.attrs.href, /billing_interval/);
});

test("round6 rejected query carrier clears stored and functional does not launder", () => {
  const stored = JSON.stringify({
    utm_source: "stored", consent_epoch: "epoch-1",
  });
  const link = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
  });
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search:
      "?utm_source=rejected&consent_epoch=epoch-9&prefill_intent=keep&billing_interval=year",
    appLinks: [link],
  });
  assert.equal(run.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(run.jar.jar.lk_deeplink, undefined);
  assert.doesNotMatch(link.attrs.href, /rejected|prefill_intent|billing_interval/);
});

test("round6 unknown query params strip from app links and current_url", () => {
  const link = fakeElement({
    "data-app-link": "",
    "data-auth-path":
      "/auth/register?utm_source=path&consent_epoch=epoch-1&email=a%40b.com&ref=partner&token=secret&custom_click_id=xyz&unknown=1&new_thread=1",
    textContent: "Start",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    dataAppLinks: [link],
  });
  assert.match(link.attrs.href, /utm_source=path/);
  assert.match(link.attrs.href, /new_thread=1/);
  assert.doesNotMatch(
    link.attrs.href,
    /email|ref=|token|custom_click|unknown|a%40b/,
  );

  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    href:
      "https://liaisonreply.com/pricing?utm_source=campaign&email=a%40b.com&ref=partner&token=secret&custom_click_id=xyz&unknown=1",
    search:
      "?utm_source=campaign&email=a%40b.com&ref=partner&token=secret&custom_click_id=xyz&unknown=1",
  });
  const pageview = sender.sent.find((e) => e.event === "$pageview");
  assert.equal(
    pageview.properties.$current_url,
    "https://liaisonreply.com/pricing?utm_source=campaign",
  );
});

test("round6 empty explicit capture clears old stored both copies", () => {
  const stored = JSON.stringify({
    utm_source: "stored", consent_epoch: "epoch-1",
  });
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search: "?utm_source=",
  });
  assert.equal(run.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(run.jar.jar.lk_deeplink, undefined);
});

test("round6 sender scrub encoded and space attribution in allowlisted keys", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
  });
  run.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "hero utm_source secret-source",
    surface: "utm_medium%3Dsecret-medium",
    cta_label: "contact a@b.com ref partner",
    destination_path:
      "https://app.liaisonreply.com/auth/register?utm_source=ok&consent_epoch=epoch-1&email=a%40b.com&custom_click_id=xyz",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked")[0];
  assert.doesNotMatch(JSON.stringify(ga), /secret|a@b|partner|custom_click/);
  assert.match(ga.destination_path, /utm_source=ok/);

  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    cta_surface: "hero utm_source secret-source",
    surface: "utm_medium%3Dsecret-medium",
  });
  const event = sender.sent.at(-1);
  assert.doesNotMatch(JSON.stringify(event.properties), /secret/);
});

test("round6 stale window variant does not rebind after cross-tab regrant", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    windowVariants: { __heroVariant: "B", __exp2Variant: "B" },
  });
  run.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "hero",
  });
  let ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.hero_variant, "B");
  // Cross-tab decline then regrant under a new epoch.
  run.jar.cookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(false, "epoch-2"))}; domain=.liaisonreply.com; path=/; secure`;
  run.windowHandlers.storage({ key: "liaison_cookie_consent" });
  run.jar.cookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-3"))}; domain=.liaisonreply.com; path=/; secure`;
  run.windowHandlers.storage({ key: "liaison_cookie_consent" });
  run.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "hero",
  });
  ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.hero_variant, undefined);
  assert.equal(ga.exp2_variant, undefined);
});

test("round6 cross-tab tombstone-only storage event strips href without click", () => {
  const stored = JSON.stringify({
    utm_source: "stored", consent_epoch: "epoch-1",
  });
  const link = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
  });
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    appLinks: [link],
  });
  assert.match(link.attrs.href, /utm_source=stored/);
  // Another tab declines: tombstone lands, consent in this tab is
  // unchanged in the stub, href must strip on the storage event.
  const decline = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=stored&consent_epoch=epoch-1",
  });
  decline.necessaryOnly.handlers.click();
  const tombstone =
    decline.sandbox.localStorage.data.liaison_attribution_cleared;
  assert.ok(tombstone);
  run.sandbox.localStorage.setItem("liaison_attribution_cleared", tombstone);
  run.windowHandlers.storage({ key: "liaison_attribution_cleared" });
  assert.doesNotMatch(link.attrs.href, /utm_source=stored/);
});

test("round7 missed intermediate decline epoch change clears variant and no-epoch query", () => {
  const link = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
  });
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=frozen-source",
    windowVariants: { __heroVariant: "B", __exp2Variant: "B" },
    appLinks: [link],
  });
  assert.match(link.attrs.href, /utm_source=frozen-source/);
  // Frozen tab misses decline; only the regrant epoch is observed.
  run.jar.cookie =
    `liaison_cookie_consent=${encodeURIComponent(consentValue(true, "epoch-3"))}; domain=.liaisonreply.com; path=/; secure`;
  run.windowHandlers.pageshow();
  assert.doesNotMatch(link.attrs.href, /frozen-source/);
  run.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_surface: "hero",
    utm_source: "frozen-source",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.hero_variant, undefined);
  assert.equal(ga.exp2_variant, undefined);
  assert.equal(ga.utm_source, undefined);
});

test("round7 sender scrub quoted multiword renamed context tone path fragment", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
  });
  run.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    cta_label: 'campaign="spring sale now" and tone: warm direct voice',
    surface: "context='my boss is angry' tail",
    destination_path:
      "https://app.liaisonreply.com/reset/abc123tokenvalue?utm_source=ok#utm_medium=frag",
    context: "relationship context value",
    tone_of_voice: "warm",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  const serialized = JSON.stringify(ga);
  assert.doesNotMatch(serialized, /spring|sale|warm direct|boss|abc123|frag/);
  assert.match(ga.destination_path, /\[redacted\]/);
  // Context and tone ride only as gated attribution under grant.
  assert.equal(ga.context, "relationship context value");
  assert.equal(ga.tone_of_voice, "warm");
  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  declined.sandbox.liaisonTrackLandingEvent("landing_cta_clicked", {
    context: "relationship context value",
    tone_of_voice: "warm",
  });
  const declinedGa = gaEvents(declined.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(declinedGa.context, undefined);
  assert.equal(declinedGa.tone_of_voice, undefined);
});

test("round7 epoch-rejected functional-only carrier extras do not capture", () => {
  const link = fakeElement({
    href: "https://app.liaisonreply.com/chat?prefill_message=hello&consent_epoch=epoch-old",
    "data-prefill-message": "extra hello",
    "data-billing-interval": "year",
  });
  runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?prefill_message=hello&billing_interval=year&consent_epoch=epoch-old",
    appLinks: [link],
  });
  assert.doesNotMatch(link.attrs.href, /prefill_message|billing_interval/);
});

test("round7 gtag generate_lead routes through sanitizer and consent", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  run.sandbox.gtag("event", "generate_lead", {
    method: "product_updates_form",
    utm_source: "secret-source",
    email: "a@b.com",
  });
  const ga = gaEvents(run.gtagCalls, "generate_lead").at(-1);
  assert.equal(ga.method, "product_updates_form");
  assert.equal(ga.utm_source, undefined);
  assert.doesNotMatch(JSON.stringify(ga), /secret|a@b/);
});

test("round8 auth hint cookie-only mints no epoch and does not adopt", () => {
  const link = fakeElement({
    "data-auth-text": "Start Free",
    "data-session-text": "Open Liaison Reply",
    "data-auth-path": "/auth/register",
    "data-session-path": "/chat",
    href: "https://app.liaisonreply.com/auth/register",
  });
  const run = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      liaison_auth_hint: "1",
    },
    sessionLinks: [link],
    hostname: "www.liaisonreply.com",
  });
  assert.equal(link.textContent, "Start Free");
  assert.equal(run.sandbox.localStorage.data.liaison_auth_hint, undefined);
  assert.equal(
    run.sandbox.localStorage.data.liaison_auth_hint_epoch,
    undefined,
  );
});

test("round8 sender scrub camelCase space-renamed structured renamed", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  run.sandbox.gtag("event", "generate_lead", {
    method: "product_updates_form",
    cta_label: "utmSource=secret-a campaign spring-sale",
  });
  const ga = gaEvents(run.gtagCalls, "generate_lead").at(-1);
  assert.doesNotMatch(JSON.stringify(ga), /secret-a|spring-sale/);
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    cta_label: '{"utmMedium":"secret-b"} source secret-c',
  });
  const event = sender.sent.at(-1);
  assert.doesNotMatch(JSON.stringify(event), /secret-[bc]/);
});

test("round8 gtag set and config sanitize page_location for decliner", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  run.sandbox.gtag("set", "page_location", "https://liaisonreply.com/?utm_source=secret-a&ref_id=secret-b");
  run.sandbox.gtag("config", "G-TEST", {
    page_location: "https://liaisonreply.com/pricing?utm_campaign=secret-c",
    page_referrer: "https://example.com/path?utm_source=secret-d",
    campaign_source: "secret-e",
    user_id: "secret-f",
  });
  run.sandbox.gtag("set", { page_location: "https://liaisonreply.com/?gclid=secret-g" });
  const serialized = JSON.stringify(run.gtagCalls);
  assert.doesNotMatch(serialized, /secret-[a-g]/);
  const config = run.gtagCalls.find((args) => args[0] === "config");
  assert.equal(config[2].page_location, "/pricing");
  assert.equal(config[2].page_referrer, undefined);
});

test("round8 tombstone overlay strips same load after storage loss", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=overlay-source&utm_medium=email",
  });
  run.necessaryOnly.handlers.click();
  assert.equal(typeof run.sandbox.__liaisonTombstoneOverlay, "string");
  delete run.sandbox.localStorage.data.liaison_attribution_cleared;
  run.jar.entries.delete("liaison_attribution_cleared|.liaisonreply.com|/");
  run.jar.entries.delete("liaison_attribution_cleared||/");
  run.acceptAll.handlers.click();
  run.sandbox.gtag("event", "landing_cta_clicked", {
    utm_source: "overlay-source",
    cta_surface: "hero",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.utm_source, undefined);
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    windowVariants: {
      __liaisonTombstoneOverlay: run.sandbox.__liaisonTombstoneOverlay,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    utm_source: "overlay-source",
  });
  assert.equal(sender.sent.at(-1).properties.utm_source, undefined);
});

test("round8 GTM gate wrapper and no raw generate_lead fallback", () => {
  const index = read("index.html");
  const deck = read("deck/index.html");
  for (const html of [index, deck]) {
    assert.match(html, /__liaisonEarlyGtagWrapped/);
    assert.match(html, /__liaisonLoadGtm/);
    assert.doesNotMatch(html, /ns\.html/);
    assert.ok(
      html.indexOf("__liaisonEarlyGtagWrapped") <
        html.indexOf("__liaisonLoadGtm = function"),
    );
  }
  assert.doesNotMatch(
    index,
    /else if \(typeof window\.gtag === "function"\) \{\s*window\.gtag\("event", "generate_lead"/,
  );
});

test("round9 gtag camelCase direct keys drop in event set config", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
  });
  run.sandbox.gtag("event", "generate_lead", {
    method: "product_updates_form",
    utmSource: "secret-a",
    utmCampaign: "secret-b",
    userId: "secret-c",
    sessionId: "secret-d",
    distinctId: "secret-e",
    campaignName: "secret-f",
    trafficSource: "secret-g",
  });
  run.sandbox.gtag("set", "utmSource", "secret-h");
  run.sandbox.gtag("set", "note", "utmCampaign=secret-i");
  run.sandbox.gtag("set", { utmMedium: "secret-j", page_title: "Pricing" });
  run.sandbox.gtag("config", "G-TEST", {
    utmSource: "secret-k",
    sessionId: "secret-l",
    page_location: "https://liaisonreply.com/pricing?utm_source=kept-source&consent_epoch=epoch-1",
  });
  const serialized = JSON.stringify(run.gtagCalls);
  assert.doesNotMatch(serialized, /secret-[a-l]/);
  assert.match(serialized, /Pricing/);
});

test("round9 renamed bare tombstone value strips every allowlisted string both senders", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=renamed-source&utm_medium=email",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "renamed-source",
    cta_label: "renamed-source",
    surface: "hero",
    utm_source: "renamed-source",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.utm_source, undefined);
  assert.equal(ga.surface, "hero");
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    windowVariants: {
      __liaisonTombstoneOverlay: run.sandbox.__liaisonTombstoneOverlay,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "renamed-source",
    cta_surface: "renamed-source",
    surface: "hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.cta_surface, undefined);
  assert.equal(event.properties.surface, "hero");
});

test("round9 decliner session_id drops in landing sender", () => {
  const declined = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  assert.equal(declined.sent.at(-1).properties.$session_id, undefined);
  const granted = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
  });
  assert.equal(typeof granted.sent.at(-1).properties.$session_id, "string");
});

test("round9 pre-consent queue purges on grant and decline", () => {
  for (const choice of ["acceptAll", "necessaryOnly"]) {
    const run = runSite({ cookies: {} });
    run.sandbox.dataLayer = [
      ["consent", "default", { analytics_storage: "denied" }],
      ["event", "landing_cta_clicked", { utmSource: "queued-secret" }],
      ["config", "G-TEST", { utm_campaign: "queued-secret" }],
      ["set", "utmSource", "queued-secret"],
      ["set", "url_passthrough", false],
      { event: "custom", campaignName: "queued-secret" },
    ];
    run[choice].handlers.click();
    const serialized = JSON.stringify(run.sandbox.dataLayer);
    assert.doesNotMatch(serialized, /queued-secret/, choice);
    assert.match(serialized, /consent/, choice);
  }
});

test("round10 gtag consent override, subcommand allowlist, control clamp", () => {
  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
  });
  declined.sandbox.gtag("consent", "update", {
    analytics_storage: "granted",
    ad_storage: "granted",
    ad_user_data: "granted",
    region: ["US"],
  });
  declined.sandbox.gtag("consent", "default", {
    analytics_storage: "granted",
  });
  declined.sandbox.gtag("get", "G-TEST", "client_id", () => {});
  declined.sandbox.gtag("Event", "landing_cta_clicked", { surface: "hero" });
  declined.sandbox.gtag("set", "url_passthrough", true);
  declined.sandbox.gtag("set", "ads_data_redaction", false);
  declined.sandbox.gtag("set", {
    allow_google_signals: true,
    send_page_view: true,
    cookie_expires: 63072000,
    page_title: "Pricing",
  });
  declined.sandbox.gtag("event", "landing_cta_clicked", {
    surface: "hero",
    url_passthrough: true,
    send_page_view: true,
    allow_google_signals: true,
  });
  declined.sandbox.gtag("config", "G-TEST", {
    url_passthrough: true,
    ads_data_redaction: false,
    send_page_view: true,
    cookie_domain: "evil.example",
  });
  const consentCalls = declined.gtagCalls.filter(
    (args) => args[0] === "consent",
  );
  assert.ok(consentCalls.length >= 2);
  consentCalls.forEach((args) => {
    assert.equal(args[2].analytics_storage, "denied");
    assert.equal(args[2].ad_storage, "denied");
    assert.equal(args[2].region, undefined);
  });
  assert.equal(
    declined.gtagCalls.some((args) => args[0] === "get" || args[0] === "Event"),
    false,
  );
  const serialized = JSON.stringify(declined.gtagCalls);
  assert.doesNotMatch(serialized, /"url_passthrough":true/);
  assert.doesNotMatch(serialized, /"ads_data_redaction":false/);
  assert.doesNotMatch(serialized, /"allow_google_signals":true/);
  assert.doesNotMatch(serialized, /evil\.example/);
  const ga = gaEvents(declined.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.url_passthrough, undefined);
  assert.equal(ga.send_page_view, undefined);
});

test("round10 dataLayer purge renamed bare tombstoned and unsafe control", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=queued-source&utm_medium=email",
  });
  run.necessaryOnly.handlers.click();
  run.sandbox.dataLayer = [
    ["consent", "default", { analytics_storage: "denied" }],
    ["set", "url_passthrough", false],
    ["set", "url_passthrough", true],
    ["set", { ads_data_redaction: false }],
    ["consent", "update", { analytics_storage: "granted" }],
    ["Event", "landing_cta_clicked", { surface: "hero" }],
    ["track", "queued-source"],
    { event: "custom", action: "queued-source" },
    { label: "(queued-source)." },
    { label: 12345 },
    ["event", "queued-source", { surface: "hero" }],
    "queued-source",
  ];
  run.acceptAll.handlers.click();
  const serialized = JSON.stringify(run.sandbox.dataLayer);
  assert.doesNotMatch(serialized, /queued-source/);
  assert.doesNotMatch(serialized, /"url_passthrough",true/);
  assert.doesNotMatch(serialized, /ads_data_redaction":false/);
  assert.doesNotMatch(serialized, /analytics_storage":"granted/);
  assert.match(serialized, /consent/);
});

test("round10 sender tombstone glued punctuated numeric event name", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=glued-source&ref_id=12345",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "xglued-source",
    cta_label: "(glued-source).",
    surface: "glued-source99",
    method: 12345,
    persona_slug: "hero",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.surface, undefined);
  assert.equal(ga.method, undefined);
  assert.equal(ga.persona_slug, "hero");
  const before = run.gtagCalls.length;
  run.sandbox.gtag("event", "glued-source", { surface: "hero" });
  run.sandbox.liaisonTrackLandingEvent("xglued-source", { surface: "hero" });
  assert.equal(
    run.gtagCalls.slice(before).some((args) => args[0] === "event"),
    false,
  );
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    windowVariants: {
      __liaisonTombstoneOverlay: run.sandbox.__liaisonTombstoneOverlay,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "glued-source!",
    cta_surface: "99glued-source",
    method: 12345,
    surface: "hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.cta_surface, undefined);
  assert.equal(event.properties.method, undefined);
  assert.equal(event.properties.surface, "hero");
  const sentBefore = sender.sent.length;
  sender.sandbox.liaisonPostHogCapture("glued-source", { surface: "hero" });
  assert.equal(sender.sent.length, sentBefore);
});

test("round10 decliner no referrer and no ephemeral join", () => {
  const declined = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(false, "epoch-1") },
    referrer: "https://example.com/from",
  });
  declined.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    surface: "hero",
  });
  const ids = declined.sent.map((event) => event.distinct_id);
  assert.equal(new Set(ids).size, ids.length);
  declined.sent.forEach((event) => {
    assert.equal(event.properties.$referrer, undefined);
    assert.equal(event.properties.$referring_domain, undefined);
    assert.equal(event.properties.$session_id, undefined);
  });
  const absent = runLandingSender({
    cookies: {},
    referrer: "https://example.com/from",
  });
  assert.equal(
    absent.sent.at(-1).properties.$referrer,
    "https://example.com",
  );
});

test("round10 gitleaks allowlist pins exact public values only", () => {
  const config = read(".gitleaks.toml");
  const regexes = [...config.matchAll(/'''([^']+)'''/g)].map(
    (match) => new RegExp(match[1]),
  );
  const index = read("index.html");
  const anonLine = index
    .split("\n")
    .find((line) => /^\s*"eyJ/.test(line));
  assert.ok(anonLine);
  // Round 12 anchored secret target: the exact secret value
  // matches, the whole assignment line does not.
  const anonSecret = anonLine.match(/"(eyJ[^"]+)"/)[1];
  assert.ok(regexes.some((regex) => regex.test(anonSecret)));
  const posthogLine = read("landing-posthog.js")
    .split("\n")
    .find((line) => line.includes("POSTHOG_API_KEY ="));
  const posthogSecret = posthogLine.match(/"(phc_[^"]+)"/)[1];
  assert.ok(regexes.some((regex) => regex.test(posthogSecret)));
  // A service-role shaped JWT in the anon assignment must not
  // match any allowlist regex. Built dynamically so no literal
  // credential shape sits in this test file.
  const b64 = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const fake = [
    b64({ alg: "HS256", typ: "JWT" }),
    b64({ role: ["service", "role"].join("_"), iss: "supabase" }),
    "x".repeat(43),
  ].join(".");
  assert.equal(
    regexes.some((regex) => regex.test(`  "${fake}";`)),
    false,
  );
  assert.equal(
    regexes.some((regex) =>
      regex.test(`const POSTHOG_API_KEY = "phc_${"a".repeat(40)}";`)),
    false,
  );
});

test("round11 sender case-fold short glued camel lower method enum", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search: "?utm_source=Google&utm_medium=abc&utm_campaign=free",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "GOOGLE",
    cta_label: "xabc",
    surface: "xGoogle",
    method: "google",
    persona_slug: "freedom",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.surface, undefined);
  // Method enum exempt and overblocking slice tune: freedom
  // rides even though free is tombstoned.
  assert.equal(ga.method, "google");
  assert.equal(ga.persona_slug, "freedom");
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    localStorageData: {
      liaison_attribution_cleared:
        run.sandbox.localStorage.data.liaison_attribution_cleared,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "GOOGLE",
    method: "google",
    surface: "hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.method, "google");
  assert.equal(event.properties.surface, "hero");
});

test("round11 gitleaks extends default rules", () => {
  const config = read(".gitleaks.toml");
  assert.match(config, /\[extend\]\s*\nuseDefault = true/);
  const workflow = read(".github/workflows/secret-scan.yml");
  assert.match(workflow, /Gitleaks scanner self-test/);
  assert.match(workflow, /--no-git/);
});

test("round12 normalized separator camel space fullwidth zero-width entity base64", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search:
      "?utm_source=google-ads&utm_medium=partner" +
      "&document_referrer=https%3A%2F%2Fexample.com%2Ffrom",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  const b64 = (value) => Buffer.from(value).toString("base64");
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "google_ads",
    cta_label: "googleAds",
    surface: "google ads",
    persona_slug: "ｇｏｏｇｌｅ-ａｄｓ",
    method: "google",
  });
  let ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.surface, undefined);
  assert.equal(ga.persona_slug, undefined);
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "part\u200bner",
    cta_label: "&#112;artner",
    surface: b64("partner"),
    persona_slug: b64(b64("partner")),
    destination_path: "https://example.com./landing",
  });
  ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.surface, undefined);
  assert.equal(ga.persona_slug, undefined);
  // Referrer hostname and trailing-dot forms strip in the
  // landing sender too.
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    localStorageData: {
      liaison_attribution_cleared:
        run.sandbox.localStorage.data.liaison_attribution_cleared,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "example.com",
    cta_label: "https://example.com./from",
    surface: "www.example.com",
    persona_slug: "hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.cta_label, undefined);
  assert.equal(event.properties.surface, undefined);
  assert.equal(event.properties.persona_slug, "hero");
});

test("round12 gitleaks anchored secret co-location checksum", () => {
  const config = read(".gitleaks.toml");
  assert.match(config, /regexTarget = "secret"/);
  assert.doesNotMatch(config, /regexTarget = "line"/);
  const regexes = [...config.matchAll(/'''([^']+)'''/g)].map(
    (match) => new RegExp(match[1]),
  );
  const index = read("index.html");
  const anonSecret = index.match(/"(eyJ[^"]+)"/)[1];
  assert.ok(regexes.some((regex) => regex.test(anonSecret)));
  // Anchored: the public secret plus anything else on the
  // value does not match an allowlist regex.
  assert.equal(
    regexes.some((regex) => regex.test(`${anonSecret} extra`)),
    false,
  );
  const workflow = read(".github/workflows/secret-scan.yml");
  assert.match(workflow, /sha256sum -c -/);
  assert.match(workflow, /Co-location self-test, round 12/);
});

test("round12 legacy salted entry checks beside canonical hashes", () => {
  const hashCanonical = (canonical, salt) => {
    let input = `${salt}:${canonical}`;
    let out = "";
    for (let round = 0; round < 64; round += 1) {
      let h1 = 0xdeadbeef;
      let h2 = 0x41c6ce57;
      for (let i = 0; i < input.length; i += 1) {
        const ch = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
        Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
        Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      out = `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)}`;
      input = `${salt}:${out}:${canonical}`;
    }
    return out;
  };
  const now = Date.now();
  const tombstone = JSON.stringify({
    v: 4,
    entries: [{
      salt: "legacy-salt",
      fields: {
        utm_source: hashCanonical("utm_source=legacyvalue", "legacy-salt"),
        document_referrer: hashCanonical(
          "document_referrer=https://legacy.example.com",
          "legacy-salt",
        ),
      },
      epoch: null,
      at: now,
    }],
    fieldHashEntries: [{
      k: "utm_source",
      h: hashCanonical("utm_source=othervalue", "canonical-v3"),
      at: now,
    }],
    at: now,
  });
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    localStorageData: { liaison_attribution_cleared: tombstone },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "legacyvalue",
    cta_label: "legacy.example.com",
    surface: "hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.cta_label, undefined);
  assert.equal(event.properties.surface, "hero");
});

test("round13 tombstone cookie encoded budget, newest strips cookie-only", () => {
  let cookies = { liaison_cookie_consent: consentValue(true, "epoch-1") };
  let localStorageData = {};
  let run = null;
  for (let i = 0; i < 40; i += 1) {
    run = runSite({
      cookies,
      localStorageData,
      search:
        `?utm_source=old-source-${i}&utm_medium=old-medium-${i}` +
        `&utm_campaign=old-campaign-${i}&utm_term=old-term-${i}` +
        `&utm_content=old-content-${i}&ref_id=old-ref-${i}` +
        `&scenario_id=old-scenario-${i}` +
        `&prefill_message=old%20message%20${i}`,
    });
    run.necessaryOnly.handlers.click();
    cookies = {
      liaison_cookie_consent: consentValue(true, "epoch-1"),
      liaison_attribution_cleared: run.jar.jar.liaison_attribution_cleared,
    };
    localStorageData = {
      liaison_attribution_cleared:
        run.sandbox.localStorage.data.liaison_attribution_cleared,
    };
  }
  run = runSite({
    cookies,
    localStorageData,
    search: "?utm_source=newest-round13-value",
  });
  run.necessaryOnly.handlers.click();
  const cookieCopy = run.jar.jar.liaison_attribution_cleared;
  assert.ok(cookieCopy, "tombstone cookie copy landed in size jar");
  assert.ok(
    "liaison_attribution_cleared".length + 1 +
      encodeURIComponent(cookieCopy).length <= 3800,
    "encoded tombstone cookie within budget",
  );
  // Cross-origin fail closed: no local copy, no overlay,
  // only the cookie copy reaches the other origin sender.
  const sender = runLandingSender({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-9"),
      liaison_attribution_cleared: cookieCopy,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "newest-round13-value",
    surface: "clean-hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.surface, "clean-hero");
  const site = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true, "epoch-9"),
      liaison_attribution_cleared: cookieCopy,
    },
  });
  site.sandbox.gtag("event", "landing_cta_clicked", {
    action: "newest-round13-value",
    surface: "clean-hero",
  });
  const ga = gaEvents(site.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.surface, "clean-hero");
});

test("round13 semicolon-less entities strip both landing senders", () => {
  const run = runSite({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-1") },
    search:
      "?utm_source=google-ads&utm_medium=partner" +
      "&utm_campaign=fish%26chips",
  });
  run.necessaryOnly.handlers.click();
  run.acceptAll.handlers.click();
  run.sandbox.gtag("event", "landing_cta_clicked", {
    action: "&#x67oogle-ads",
    cta_label: "&#112artner",
    surface: "fish&ampchips",
    persona_slug: "clean-hero",
  });
  const ga = gaEvents(run.gtagCalls, "landing_cta_clicked").at(-1);
  assert.equal(ga.action, undefined);
  assert.equal(ga.cta_label, undefined);
  assert.equal(ga.surface, undefined);
  assert.equal(ga.persona_slug, "clean-hero");
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    localStorageData: {
      liaison_attribution_cleared:
        run.sandbox.localStorage.data.liaison_attribution_cleared,
    },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "&#X67oogle-ads",
    cta_label: "&#112artner",
    surface: "fish&ampchips",
    persona_slug: "clean-hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.cta_label, undefined);
  assert.equal(event.properties.surface, undefined);
  assert.equal(event.properties.persona_slug, "clean-hero");
});

test("round13 legacy tombstone without any set still strips", () => {
  const hashCanonical = (canonical, salt) => {
    let input = `${salt}:${canonical}`;
    let out = "";
    for (let round = 0; round < 64; round += 1) {
      let h1 = 0xdeadbeef;
      let h2 = 0x41c6ce57;
      for (let i = 0; i < input.length; i += 1) {
        const ch = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
        Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
        Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      out = `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)}`;
      input = `${salt}:${out}:${canonical}`;
    }
    return out;
  };
  const tombstone = JSON.stringify({
    v: 4,
    entries: [],
    fieldHashEntries: [{
      k: "utm_source",
      h: hashCanonical("utm_source=legacyvalue", "canonical-v3"),
      at: Date.now(),
    }],
    at: Date.now(),
  });
  const sender = runLandingSender({
    cookies: { liaison_cookie_consent: consentValue(true, "epoch-9") },
    localStorageData: { liaison_attribution_cleared: tombstone },
  });
  sender.sandbox.liaisonPostHogCapture("landing_cta_clicked", {
    action: "legacyvalue",
    surface: "clean-hero",
  });
  const event = sender.sent.at(-1);
  assert.equal(event.properties.action, undefined);
  assert.equal(event.properties.surface, "clean-hero");
});
