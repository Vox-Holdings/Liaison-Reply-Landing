const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const QUERY = "?utm_source=news&utm_campaign=launch&ref_id=ref-1&scenario_id=difficult-boss";
const ATTRIBUTION_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref_id",
  "scenario_id",
  "prefill",
  "landing_distinct_id",
];
const LANDING_ID = "lr_landing_3b241101-e2bb-4255-8caf-4136c566a962";

function storage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = String(value);
    },
    removeItem: (key) => {
      delete data[key];
    },
  };
}

function consentValue(continuity) {
  return JSON.stringify({
    necessary: true,
    continuity,
    consentEpoch: "epoch-1",
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
}

// Domain aware cookie jar, same shape as landing-identity-handoff tests.
function cookieJar(initial = {}) {
  const entries = new Map();
  const jar = {};
  const keyFor = (name, domain) => `${name}|${domain || ""}`;
  const refresh = () => {
    for (const name of Object.keys(jar)) delete jar[name];
    for (const [key, value] of entries) jar[key.split("|")[0]] = value;
  };
  for (const [name, value] of Object.entries(initial)) {
    entries.set(keyFor(name, ".liaisonreply.com"), value);
  }
  refresh();
  return {
    jar,
    get cookie() {
      return [...entries]
        .map(([key, value]) => `${key.split("|")[0]}=${encodeURIComponent(value)}`)
        .join("; ");
    },
    set cookie(raw) {
      const [pair, ...attrs] = raw.split(";").map((part) => part.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = decodeURIComponent(pair.slice(eq + 1));
      const domainAttr = attrs.find((attr) => /^domain=/i.test(attr));
      const domain = domainAttr ? domainAttr.split("=")[1] : "";
      const expired = attrs.some((attr) => /^expires=Thu, 01 Jan 1970/i.test(attr));
      if (expired || value === "") {
        entries.delete(keyFor(name, domain));
      } else {
        entries.set(keyFor(name, domain), value);
      }
      refresh();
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

function runSite({ cookies = {}, localStorageData = {}, search = QUERY } = {}) {
  const jar = cookieJar(cookies);
  const acceptAll = fakeElement({ "data-cookie-action": "accept-all" });
  const necessaryOnly = fakeElement({ "data-cookie-action": "necessary-only" });
  const plainLink = fakeElement({
    href: "https://app.liaisonreply.com/auth/register?billing_interval=year",
  });
  const appLink = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
    "data-app-link": "",
    "data-auth-path": "/auth/register",
    "data-session-path": "/chat",
  });
  const sessionLink = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
    "data-session-primary": "",
    "data-auth-path": "/auth/register",
    "data-session-path": "/chat",
  });
  const bySelector = {
    "[data-cookie-action]": [acceptAll, necessaryOnly],
    '[data-cookie-action="accept-all"]': [acceptAll],
    '[data-cookie-action="necessary-only"]': [necessaryOnly],
    'a[href^="https://app.liaisonreply.com"]': [plainLink, appLink, sessionLink],
    "[data-app-link]": [appLink],
    "[data-session-primary]": [sessionLink],
  };
  const sandbox = {
    localStorage: storage(localStorageData),
    sessionStorage: storage(),
    location: {
      pathname: "/",
      search,
      href: `https://liaisonreply.com/${search}`,
      origin: "https://liaisonreply.com",
      hostname: "liaisonreply.com",
      protocol: "https:",
    },
    navigator: {},
    gtag: () => {},
    syncLiaisonClarity: () => {},
    liaisonPostHogCapture: () => {},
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
      addEventListener: () => {},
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
  return { sandbox, jar, acceptAll, necessaryOnly, plainLink, appLink, sessionLink };
}

function assertNoAttribution(link, label) {
  const url = new URL(link.attrs.href);
  for (const key of ATTRIBUTION_KEYS) {
    assert.equal(url.searchParams.has(key), false, `${label} must not carry ${key}: ${link.attrs.href}`);
  }
}

function assertDecorated(link, label) {
  const url = new URL(link.attrs.href);
  assert.equal(url.searchParams.get("utm_source"), "news", label);
  assert.equal(url.searchParams.get("ref_id"), "ref-1", label);
}

test("consenting control: accepted visit decorates app links and stores attribution", () => {
  const { sandbox, jar, plainLink, appLink, sessionLink } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
  });
  assertDecorated(plainLink, "plain link");
  assertDecorated(appLink, "app link");
  assertDecorated(sessionLink, "session link");
  assert.equal(JSON.parse(sandbox.localStorage.data.lk_deeplink).utm_source, "news");
  assert.equal(JSON.parse(jar.jar.lk_deeplink).ref_id, "ref-1");
});

test("absent consent then accept still captures this visit (funnel preserved)", () => {
  const { sandbox, acceptAll, appLink } = runSite({});
  assertNoAttribution(appLink, "app link before choice");
  acceptAll.handlers.click();
  assertDecorated(appLink, "app link after accept");
  assert.equal(JSON.parse(sandbox.localStorage.data.lk_deeplink).utm_source, "news");
});

test("decline clears attribution cookies, mirrors and handoff, and cleans app-link hrefs", () => {
  const stored = JSON.stringify({ utm_source: "news", ref_id: "ref-1" });
  const { sandbox, jar, necessaryOnly, plainLink, appLink, sessionLink } = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
      liaison_auth_hint: "1",
      liaison_landing_identity_transport: LANDING_ID,
    },
    localStorageData: {
      lk_deeplink: stored,
      liaison_auth_hint: "1",
      liaison_posthog_distinct_id: LANDING_ID,
    },
  });
  assertDecorated(appLink, "app link before decline");
  necessaryOnly.handlers.click();
  assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(sandbox.localStorage.data.liaison_posthog_distinct_id, undefined);
  assert.equal(jar.jar.lk_deeplink, undefined);
  assert.equal(jar.jar.liaison_auth_hint, undefined);
  assert.equal(jar.jar.liaison_landing_identity_transport, undefined);
  assertNoAttribution(plainLink, "plain link after decline");
  assertNoAttribution(appLink, "app link after decline");
  assertNoAttribution(sessionLink, "session link after decline");
  // Pricing selection is not attribution and survives decline.
  assert.equal(new URL(plainLink.attrs.href).searchParams.get("billing_interval"), "year");
});

test("same-load re-grant after decline does not resurrect cleared decoration", () => {
  const { sandbox, jar, necessaryOnly, acceptAll, plainLink, appLink, sessionLink } = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
  });
  assertDecorated(appLink, "app link before decline");
  necessaryOnly.handlers.click();
  acceptAll.handlers.click();
  assertNoAttribution(plainLink, "plain link after re-grant");
  assertNoAttribution(appLink, "app link after re-grant");
  assertNoAttribution(sessionLink, "session link after re-grant");
  assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(jar.jar.lk_deeplink, undefined);
});

test("declined or absent consent strips attribution params already on app-link hrefs", () => {
  for (const cookies of [{ liaison_cookie_consent: consentValue(false) }, {}]) {
    const { sandbox, jar, plainLink, appLink } = runSite({ cookies });
    plainLink.attrs.href =
      "https://app.liaisonreply.com/auth/register?utm_source=old&ref_id=old" +
      `&landing_distinct_id=${LANDING_ID}&billing_interval=month`;
    delete plainLink.dataset.baseHref;
    sandbox.liaisonHydrateLinks();
    assertNoAttribution(plainLink, "plain link with stale href params");
    assertNoAttribution(appLink, "app link");
    assert.equal(new URL(plainLink.attrs.href).searchParams.get("billing_interval"), "month");
    assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
    assert.equal(jar.jar.lk_deeplink, undefined);
  }
});

test("re-grant on a load that started declined does not recapture the query", () => {
  const { sandbox, jar, acceptAll, appLink } = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
  });
  assertNoAttribution(appLink, "app link while declined");
  acceptAll.handlers.click();
  assertNoAttribution(appLink, "app link after re-grant");
  assert.equal(sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(jar.jar.lk_deeplink, undefined);
});
