const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const QUERY = "?utm_source=news&utm_campaign=launch&ref_id=ref-1&scenario_id=difficult-boss&variant=calm";
const ATTRIBUTION_KEYS = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref_id",
  "scenario_id",
  "scenario_surface",
  "prefill",
  "variant",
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

function runSite({ cookies = {}, localStorageData = {}, search = QUERY, scenario = false } = {}) {
  const jar = cookieJar(cookies);
  const acceptAll = fakeElement({ "data-cookie-action": "accept-all" });
  const necessaryOnly = fakeElement({ "data-cookie-action": "necessary-only" });
  const scenarioAttrs = scenario
    ? {
        "data-scenario-id": "difficult-boss",
        "data-scenario-surface": "guide",
        "data-prefill-message": "Help me reply",
        "data-context": "work",
        "data-billing-interval": "year",
      }
    : {};
  const plainLink = fakeElement({
    href: scenario
      ? "https://app.liaisonreply.com/auth/register?scenario_id=difficult-boss" +
        "&scenario_surface=guide&billing_interval=year"
      : "https://app.liaisonreply.com/auth/register?billing_interval=year",
  });
  const appLink = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
    "data-app-link": "",
    "data-auth-path": "/auth/register",
    "data-session-path": "/chat",
    ...scenarioAttrs,
  });
  const sessionLink = fakeElement({
    href: "https://app.liaisonreply.com/auth/register",
    "data-session-primary": "",
    "data-auth-path": "/auth/register",
    "data-session-path": "/chat",
    ...scenarioAttrs,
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
  assert.equal(url.searchParams.get("variant"), "calm", label);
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

test("B2: re-grant from declined clears pre-existing mirrors, granted reload stays clean", () => {
  const stored = JSON.stringify({ utm_source: "old", ref_id: "old-ref", scenario_id: "old" });
  const first = runSite({
    cookies: { liaison_cookie_consent: consentValue(false), lk_deeplink: stored },
    localStorageData: { lk_deeplink: stored },
    search: "",
  });
  assertNoAttribution(first.appLink, "app link while declined");
  first.acceptAll.handlers.click();
  // Mirrors are gone at re-grant, and the consent cookie survives.
  assert.equal(first.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(first.jar.jar.lk_deeplink, undefined);
  assert.equal(JSON.parse(first.jar.jar.liaison_cookie_consent).continuity, true);
  assertNoAttribution(first.appLink, "app link after re-grant");
  // Reload under granted consent with whatever storage survived:
  // nothing resurrects onto links or back into the mirror.
  const second = runSite({
    cookies: { ...first.jar.jar },
    localStorageData: { ...first.sandbox.localStorage.data },
    search: "",
  });
  assertNoAttribution(second.plainLink, "plain link on granted reload");
  assertNoAttribution(second.appLink, "app link on granted reload");
  assertNoAttribution(second.sessionLink, "session link on granted reload");
  assert.equal(second.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(second.jar.jar.lk_deeplink, undefined);
});

test("B3: data-scenario links are clean without consent, carry scenario when consenting", () => {
  const assertKeepers = (link, label) => {
    const url = new URL(link.attrs.href);
    assert.equal(url.searchParams.get("prefill_message"), "Help me reply", label);
    assert.equal(url.searchParams.get("context"), "work", label);
    assert.equal(url.searchParams.get("billing_interval"), "year", label);
  };
  // Declined, then same-load re-grant (suppressed): no scenario
  // params on plain, app, or session links; visitor choices stay.
  const declined = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    search: "",
    scenario: true,
  });
  for (const [link, label] of [
    [declined.plainLink, "plain link while declined"],
    [declined.appLink, "app link while declined"],
    [declined.sessionLink, "session link while declined"],
  ]) {
    assertNoAttribution(link, label);
  }
  assertKeepers(declined.appLink, "app link keepers while declined");
  assertKeepers(declined.sessionLink, "session link keepers while declined");
  assert.equal(new URL(declined.plainLink.attrs.href).searchParams.get("billing_interval"), "year");
  declined.acceptAll.handlers.click();
  assertNoAttribution(declined.plainLink, "plain link after suppressed re-grant");
  assertNoAttribution(declined.appLink, "app link after suppressed re-grant");
  assertNoAttribution(declined.sessionLink, "session link after suppressed re-grant");
  assertKeepers(declined.appLink, "app link keepers after suppressed re-grant");
  // Consenting control: scenario params still carry.
  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "",
    scenario: true,
  });
  for (const [link, label] of [
    [granted.plainLink, "plain link while granted"],
    [granted.appLink, "app link while granted"],
    [granted.sessionLink, "session link while granted"],
  ]) {
    const url = new URL(link.attrs.href);
    assert.equal(url.searchParams.get("scenario_id"), "difficult-boss", label);
    assert.equal(url.searchParams.get("scenario_surface"), "guide", label);
  }
  assertKeepers(granted.appLink, "app link keepers while granted");
});

test("absent consent with seeded mirror: Accept with no query clears old, reload clean", () => {
  const stored = JSON.stringify({
    utm_source: "old",
    utm_medium: "old-medium",
    ref_id: "old-ref",
    scenario_id: "old-scenario",
  });
  const first = runSite({
    cookies: { lk_deeplink: stored },
    localStorageData: { lk_deeplink: stored },
    search: "",
  });
  assertNoAttribution(first.appLink, "app link while consent absent");
  first.acceptAll.handlers.click();
  assert.equal(first.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(first.jar.jar.lk_deeplink, undefined);
  assert.equal(JSON.parse(first.jar.jar.liaison_cookie_consent).continuity, true);
  for (const [link, label] of [
    [first.plainLink, "plain link after absent Accept"],
    [first.appLink, "app link after absent Accept"],
    [first.sessionLink, "session link after absent Accept"],
  ]) {
    assertNoAttribution(link, label);
    assert.equal(link.attrs.href.includes("old"), false, label);
  }
  const second = runSite({
    cookies: { ...first.jar.jar },
    localStorageData: { ...first.sandbox.localStorage.data },
    search: "",
  });
  assertNoAttribution(second.plainLink, "plain link on granted reload");
  assertNoAttribution(second.appLink, "app link on granted reload");
  assertNoAttribution(second.sessionLink, "session link on granted reload");
  assert.equal(second.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(second.jar.jar.lk_deeplink, undefined);
});

test("absent consent with seeded mirror: Accept captures only the current query", () => {
  const stored = JSON.stringify({
    utm_source: "old",
    utm_medium: "old-medium",
    ref_id: "old-ref",
    scenario_id: "old-scenario",
  });
  const first = runSite({
    cookies: { lk_deeplink: stored },
    localStorageData: { lk_deeplink: stored },
    search: "?utm_source=fresh&utm_campaign=now&ref_id=fresh-ref",
  });
  assertNoAttribution(first.appLink, "app link while consent absent");
  first.acceptAll.handlers.click();
  for (const saved of [first.sandbox.localStorage.data.lk_deeplink, first.jar.jar.lk_deeplink]) {
    assert.equal(saved.includes("old"), false, saved);
    const parsed = JSON.parse(saved);
    assert.equal(parsed.utm_source, "fresh");
    assert.equal(parsed.utm_campaign, "now");
    assert.equal(parsed.ref_id, "fresh-ref");
    assert.equal(parsed.utm_medium, undefined);
    assert.equal(parsed.scenario_id, undefined);
  }
  for (const [link, label] of [
    [first.plainLink, "plain link after absent Accept"],
    [first.appLink, "app link after absent Accept"],
    [first.sessionLink, "session link after absent Accept"],
  ]) {
    const url = new URL(link.attrs.href);
    assert.equal(url.searchParams.get("utm_source"), "fresh", label);
    assert.equal(url.searchParams.get("ref_id"), "fresh-ref", label);
    assert.equal(link.attrs.href.includes("old"), false, label);
  }
  const second = runSite({
    cookies: { ...first.jar.jar },
    localStorageData: { ...first.sandbox.localStorage.data },
    search: "",
  });
  assert.equal(new URL(second.appLink.attrs.href).searchParams.get("utm_source"), "fresh");
  assert.equal(second.appLink.attrs.href.includes("old"), false);
  assert.equal(second.sandbox.localStorage.data.lk_deeplink.includes("old"), false);
  assert.equal(second.jar.jar.lk_deeplink.includes("old"), false);
});
