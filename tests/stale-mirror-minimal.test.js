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
  "first_touch_variant",
  "first_touch_utm_source",
  "first_touch_utm_medium",
  "first_touch_utm_campaign",
  "first_touch_utm_content",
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

function runSite({ cookies = {}, localStorageData = {}, search = QUERY, scenario = false, pathname = "/", pageAttribution = false } = {}) {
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
    ...(pageAttribution ? { "data-variant": "calm" } : {}),
  });
  // Mirrors calm/index.html: the body declares the arm identity, the
  // CTA hrefs themselves stay plain register URLs.
  const pageAttributionEl = pageAttribution
    ? fakeElement({
        "data-page-attribution": "",
        "data-variant": "calm",
        "data-utm-source": "liaisonreply.com",
        "data-utm-medium": "landing-variant",
        "data-utm-campaign": "calm",
        "data-utm-content": "variant-calm",
      })
    : null;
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
      pathname,
      search,
      href: `https://liaisonreply.com${pathname}${search}`,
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
      querySelector: (selector) =>
        selector === "[data-page-attribution]" ? pageAttributionEl : null,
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

const CALM_ARM = {
  variant: "calm",
  utm_source: "liaisonreply.com",
  utm_medium: "landing-variant",
  utm_campaign: "calm",
  utm_content: "variant-calm",
};

function assertCalmArm(link, label) {
  const url = new URL(link.attrs.href);
  for (const [key, value] of Object.entries(CALM_ARM)) {
    assert.equal(url.searchParams.get(key), value, `${label} ${key}: ${link.attrs.href}`);
  }
}

test("calm clean entry, already granted: arm stored from the page, cross-page conversion keeps it", () => {
  const calm = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "",
    pathname: "/calm/",
    pageAttribution: true,
  });
  assert.deepEqual(JSON.parse(calm.sandbox.localStorage.data.lk_deeplink), CALM_ARM);
  assert.deepEqual(JSON.parse(calm.jar.jar.lk_deeplink), CALM_ARM);
  assertCalmArm(calm.plainLink, "plain link on /calm/");
  assertCalmArm(calm.appLink, "app link on /calm/");
  assertCalmArm(calm.sessionLink, "session link on /calm/");
  // Footer leakage: the same consenting visitor converts from Home or
  // Pricing, which declare no arm, and still counts for arm B.
  for (const pathname of ["/", "/pricing.html"]) {
    const next = runSite({
      cookies: { ...calm.jar.jar },
      localStorageData: { ...calm.sandbox.localStorage.data },
      search: "",
      pathname,
    });
    assertCalmArm(next.plainLink, `plain link on ${pathname}`);
    assertCalmArm(next.appLink, `app link on ${pathname}`);
    assertCalmArm(next.sessionLink, `session link on ${pathname}`);
  }
});

test("calm clean entry, absent consent then Accept: nothing before, arm stored on Accept", () => {
  const calm = runSite({ search: "", pathname: "/calm/", pageAttribution: true });
  assertNoAttribution(calm.plainLink, "plain link before choice");
  assertNoAttribution(calm.appLink, "app link before choice");
  assertNoAttribution(calm.sessionLink, "session link before choice");
  assert.equal(calm.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(calm.jar.jar.lk_deeplink, undefined);
  calm.acceptAll.handlers.click();
  assert.deepEqual(JSON.parse(calm.sandbox.localStorage.data.lk_deeplink), CALM_ARM);
  assert.deepEqual(JSON.parse(calm.jar.jar.lk_deeplink), CALM_ARM);
  assertCalmArm(calm.appLink, "app link after Accept");
  assertCalmArm(calm.sessionLink, "session link after Accept");
  const home = runSite({
    cookies: { ...calm.jar.jar },
    localStorageData: { ...calm.sandbox.localStorage.data },
    search: "",
    pathname: "/",
  });
  assertCalmArm(home.sessionLink, "session link converting from Home");
});

test("calm clean entry, declined: arm identity is never stored or carried", () => {
  // Decline at the banner on a clean /calm/ entry.
  const declined = runSite({ search: "", pathname: "/calm/", pageAttribution: true });
  declined.necessaryOnly.handlers.click();
  assert.equal(declined.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(declined.jar.jar.lk_deeplink, undefined);
  assertNoAttribution(declined.plainLink, "plain link after Decline");
  assertNoAttribution(declined.appLink, "app link after Decline");
  assertNoAttribution(declined.sessionLink, "session link after Decline");
  // Arriving already declined: same, despite data-variant in the DOM.
  const already = runSite({
    cookies: { liaison_cookie_consent: consentValue(false) },
    search: "",
    pathname: "/calm/",
    pageAttribution: true,
  });
  assert.equal(already.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(already.jar.jar.lk_deeplink, undefined);
  assertNoAttribution(already.plainLink, "plain link while declined");
  assertNoAttribution(already.appLink, "app link while declined");
  assertNoAttribution(already.sessionLink, "session link while declined");
  // Declining after a granted calm visit clears the stored arm.
  const granted = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "",
    pathname: "/calm/",
    pageAttribution: true,
  });
  assert.deepEqual(JSON.parse(granted.sandbox.localStorage.data.lk_deeplink), CALM_ARM);
  granted.necessaryOnly.handlers.click();
  assert.equal(granted.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(granted.jar.jar.lk_deeplink, undefined);
  assertNoAttribution(granted.sessionLink, "session link after declining");
});

test("no page attribution element: granted clean visit stores and carries nothing (homepage inert)", () => {
  const home = runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "",
    pathname: "/",
  });
  assert.equal(home.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(home.jar.jar.lk_deeplink, undefined);
  assertNoAttribution(home.plainLink, "plain link on homepage");
  assertNoAttribution(home.appLink, "app link on homepage");
  assertNoAttribution(home.sessionLink, "session link on homepage");
});

// Attribution precedence matrix. Policy (site.js currentAttribution):
// consent first; page-declared arm variant wins over stored and over a
// stray variant query value; tagged query wins traffic labels over page
// defaults and stored; stored genuine first touch is preserved in
// first_touch_* fields; pages with no declared arm keep the original
// stored-then-query order (arm A regression).
const OLD_TOUCH = {
  variant: "hero-b",
  utm_source: "old-source",
  utm_medium: "old-medium",
  utm_campaign: "old-campaign",
  utm_content: "old-content",
};

function calmGranted(extra = {}) {
  return runSite({
    cookies: { liaison_cookie_consent: consentValue(true) },
    search: "",
    pathname: "/calm/",
    pageAttribution: true,
    ...extra,
  });
}

test("matrix: stored old campaign plus /calm/ counts arm B, first touch preserved separate", () => {
  const stored = JSON.stringify(OLD_TOUCH);
  const calm = calmGranted({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
  });
  for (const [link, label] of [
    [calm.plainLink, "plain register link"],
    [calm.appLink, "app link"],
    [calm.sessionLink, "session link"],
  ]) {
    const url = new URL(link.attrs.href);
    assert.equal(url.searchParams.get("variant"), "calm", label);
    assert.equal(url.searchParams.get("utm_campaign"), "calm", label);
    assert.equal(url.searchParams.get("utm_source"), "liaisonreply.com", label);
    assert.equal(url.searchParams.get("utm_medium"), "landing-variant", label);
    assert.equal(url.searchParams.get("utm_content"), "variant-calm", label);
    assert.equal(url.searchParams.get("first_touch_variant"), "hero-b", label);
    assert.equal(url.searchParams.get("first_touch_utm_source"), "old-source", label);
    assert.equal(url.searchParams.get("first_touch_utm_medium"), "old-medium", label);
    assert.equal(url.searchParams.get("first_touch_utm_campaign"), "old-campaign", label);
    assert.equal(url.searchParams.get("first_touch_utm_content"), "old-content", label);
  }
  const saved = JSON.parse(calm.sandbox.localStorage.data.lk_deeplink);
  assert.equal(saved.variant, "calm");
  assert.equal(saved.utm_campaign, "calm");
  assert.equal(saved.first_touch_utm_campaign, "old-campaign");
  // Cross-page: converting from Home or Pricing still counts arm B and
  // keeps the preserved first touch readable.
  for (const pathname of ["/", "/pricing.html"]) {
    const next = runSite({
      cookies: { ...calm.jar.jar },
      localStorageData: { ...calm.sandbox.localStorage.data },
      search: "",
      pathname,
    });
    const url = new URL(next.sessionLink.attrs.href);
    assert.equal(url.searchParams.get("variant"), "calm", pathname);
    assert.equal(url.searchParams.get("utm_campaign"), "calm", pathname);
    assert.equal(url.searchParams.get("first_touch_utm_campaign"), "old-campaign", pathname);
  }
});

test("matrix: tagged query on /calm/ wins traffic labels, never the variant", () => {
  const calm = calmGranted({
    search:
      "?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12" +
      "&utm_content=arm_b&variant=arm-a",
  });
  const url = new URL(calm.plainLink.attrs.href);
  assert.equal(url.searchParams.get("variant"), "calm");
  assert.equal(url.searchParams.get("utm_source"), "x");
  assert.equal(url.searchParams.get("utm_medium"), "organic");
  assert.equal(url.searchParams.get("utm_campaign"), "calm_test_2026_12");
  assert.equal(url.searchParams.get("utm_content"), "arm_b");
});

test("matrix: stored old plus tagged query on /calm/: query labels, page variant, old first touch", () => {
  const stored = JSON.stringify(OLD_TOUCH);
  const calm = calmGranted({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search:
      "?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_b",
  });
  const url = new URL(calm.plainLink.attrs.href);
  assert.equal(url.searchParams.get("variant"), "calm");
  assert.equal(url.searchParams.get("utm_source"), "x");
  assert.equal(url.searchParams.get("utm_campaign"), "calm_test_2026_12");
  assert.equal(url.searchParams.get("first_touch_utm_source"), "old-source");
  assert.equal(url.searchParams.get("first_touch_utm_campaign"), "old-campaign");
});

test("matrix: returning calm visitor invents no first touch; existing first touch never replaced", () => {
  const returning = calmGranted({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: JSON.stringify(CALM_ARM),
    },
    localStorageData: { lk_deeplink: JSON.stringify(CALM_ARM) },
  });
  assert.deepEqual(
    JSON.parse(returning.sandbox.localStorage.data.lk_deeplink),
    CALM_ARM,
  );
  const withFirstTouch = {
    ...CALM_ARM,
    first_touch_utm_campaign: "old-campaign",
    first_touch_utm_source: "old-source",
  };
  const again = calmGranted({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: JSON.stringify(withFirstTouch),
    },
    localStorageData: { lk_deeplink: JSON.stringify(withFirstTouch) },
    search: "?utm_source=x&utm_campaign=calm_test_2026_12",
  });
  const url = new URL(again.plainLink.attrs.href);
  assert.equal(url.searchParams.get("variant"), "calm");
  assert.equal(url.searchParams.get("utm_campaign"), "calm_test_2026_12");
  assert.equal(url.searchParams.get("first_touch_utm_campaign"), "old-campaign");
  assert.equal(url.searchParams.get("first_touch_utm_source"), "old-source");
});

test("matrix: decline clears arm and first touch; absent Accept captures page arm only", () => {
  const stored = JSON.stringify(OLD_TOUCH);
  const granted = calmGranted({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
  });
  granted.necessaryOnly.handlers.click();
  assert.equal(granted.sandbox.localStorage.data.lk_deeplink, undefined);
  assert.equal(granted.jar.jar.lk_deeplink, undefined);
  assertNoAttribution(granted.plainLink, "plain link after Decline");
  assertNoAttribution(granted.sessionLink, "session link after Decline");

  // Seeded mirror under absent consent is pre-consent state: Accept
  // clears it and captures only the page arm, no first touch resurrected.
  const absent = runSite({
    cookies: { lk_deeplink: stored },
    localStorageData: { lk_deeplink: stored },
    search: "",
    pathname: "/calm/",
    pageAttribution: true,
  });
  assertNoAttribution(absent.plainLink, "plain link before choice");
  absent.acceptAll.handlers.click();
  assert.deepEqual(
    JSON.parse(absent.sandbox.localStorage.data.lk_deeplink),
    CALM_ARM,
  );
  assertCalmArm(absent.sessionLink, "session link after Accept");
  assert.equal(absent.sessionLink.attrs.href.includes("old-"), false);
});

test("matrix: same-load decline then accept on /calm/ stays suppressed", () => {
  const calm = runSite({ search: "", pathname: "/calm/", pageAttribution: true });
  calm.necessaryOnly.handlers.click();
  calm.acceptAll.handlers.click();
  assert.equal(calm.sandbox.localStorage.data.lk_deeplink, undefined);
  assertNoAttribution(calm.plainLink, "plain link after same-load re-grant");
  assertNoAttribution(calm.sessionLink, "session link after same-load re-grant");
});

test("matrix: arm A regression, no page arm keeps stored then query order, no first touch added", () => {
  const stored = JSON.stringify(OLD_TOUCH);
  const homeStoredOnly = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search: "",
    pathname: "/",
  });
  let url = new URL(homeStoredOnly.plainLink.attrs.href);
  assert.equal(url.searchParams.get("variant"), "hero-b");
  assert.equal(url.searchParams.get("utm_campaign"), "old-campaign");
  assert.equal(url.searchParams.has("first_touch_utm_campaign"), false);

  const homeTagged = runSite({
    cookies: {
      liaison_cookie_consent: consentValue(true),
      lk_deeplink: stored,
    },
    localStorageData: { lk_deeplink: stored },
    search: "?utm_source=x&utm_campaign=calm_test_2026_12&utm_content=arm_a&variant=arm-a",
    pathname: "/",
  });
  url = new URL(homeTagged.plainLink.attrs.href);
  assert.equal(url.searchParams.get("variant"), "arm-a");
  assert.equal(url.searchParams.get("utm_source"), "x");
  assert.equal(url.searchParams.get("utm_campaign"), "calm_test_2026_12");
  assert.equal(url.searchParams.get("utm_content"), "arm_a");
  assert.equal(url.searchParams.has("first_touch_utm_campaign"), false);
});
