(() => {
  const APP_ORIGIN = "https://app.liaisonreply.com";
  const ATTR_STORAGE_KEY = "lk_deeplink";
  const AUTH_HINT_KEY = "liaison_auth_hint";
  const COOKIE_CONSENT_KEY = "liaison_cookie_consent";
  const LANDING_DISTINCT_ID_KEY = "liaison_posthog_distinct_id";
  const LANDING_DISTINCT_ID_PARAM = "landing_distinct_id";
  const LANDING_TRANSPORT_COOKIE_NAME = "liaison_landing_identity_transport";
  // One day: long enough for a middle-clicked tab opened later the same
  // day, short enough that a stale transport cannot merge a much later
  // signup. The app deletes the cookie after its capture decision.
  const LANDING_TRANSPORT_COOKIE_DAYS = 1;
  const LANDING_DISTINCT_ID_PATTERN =
    /^lr_landing_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|id-\d+-[a-z0-9]{6,20})$/i;
  const ROOT_COOKIE_DOMAIN = ".liaisonreply.com";
  // Frozen variant experiment schema. See
  // docs/experiment-calm-test-2026-12.md for the launch record.
  const TEST_CAMPAIGN = "calm_test_2026_12";
  const TEST_TERM_PATTERN =
    /^post_([a-z0-9][a-z0-9_-]{0,63})__block_([a-z0-9][a-z0-9_-]{0,31})$/;
  // Attribution params that must never ride an app link unless
  // continuity consent is granted. billing_interval is excluded: it is
  // the visitor's pricing selection, not stored attribution.
  const ATTRIBUTION_PARAM_KEYS = [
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
    "experiment_arm",
    "experiment_post_id",
    "experiment_block_id",
    "first_touch_variant",
    "first_touch_utm_source",
    "first_touch_utm_medium",
    "first_touch_utm_campaign",
    "first_touch_utm_content",
    LANDING_DISTINCT_ID_PARAM,
  ];
  // Set when consent is declined in this page load, or re-granted
  // after a decline. While set, this load's query string and any old
  // stored values are never recaptured or redecorated onto app links;
  // only a fresh attributed visit under granted consent captures.
  let attributionSuppressedThisLoad = false;
  window.__liaisonSiteJsPresent = true;

  const ANALYTICS_COOKIE_NAMES = [
    "_ga",
    "_ga_FMVPQNPPDD",
    "_gid",
    "_gat",
    "_clck",
    "_clsk",
    "CLID",
    "ANONCHK",
    "MR",
    "MUID",
    "SM",
  ];
  const CLARITY_PROJECT_ID = "xi5oly3huc";

  function safeGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Ignore storage failures.
    }
  }

  function safeRemove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage failures.
    }
  }

  // Round 6 GA decliner payload: GA consent denied still sends a
  // cookieless ping, so a non-consenting event must carry no query
  // attribution anywhere in the GA payload. destination_path and any
  // other URL-like value strip to origin plus pathname, and utm, ref,
  // scenario, prefill, context, billing, transported-id, click-id,
  // and variant keys drop entirely. Granted payloads are unchanged:
  // continuity consent covers that attribution, stated in the PR body.
  const GA_NON_CONSENTING_DROP_KEY =
    /^(?:utm_|first_touch_|ref(?:$|_)|referr|scenario|prefill|context(?:$|_)|billing|landing_distinct_id|variant|experiment_|exp2_variant|hero_variant|gclid|fbclid|msclkid)/i;

  function testLinkIdentity() {
    const params = new URLSearchParams(window.location.search);
    if (
      params.get("utm_source") !== "x" ||
      params.get("utm_medium") !== "organic" ||
      params.get("utm_campaign") !== TEST_CAMPAIGN
    ) {
      return null;
    }
    const content = params.get("utm_content");
    const term = TEST_TERM_PATTERN.exec(params.get("utm_term") || "");
    if ((content !== "arm_a" && content !== "arm_b") || !term) {
      return null;
    }
    const path = window.location.pathname || "/";
    const arm = content === "arm_a" ? "a" : "b";
    const matching =
      arm === "a"
        ? path === "/" || path === "/index.html"
        : path === "/calm/" || path === "/calm/index.html";
    if (!matching) {
      return null;
    }
    return {
      experiment_arm: arm,
      experiment_post_id: term[1],
      experiment_block_id: term[2],
    };
  }

  function isTestCampaignLink() {
    const params = new URLSearchParams(window.location.search);
    return params.get("utm_campaign") === TEST_CAMPAIGN;
  }

  function stripQueryAndFragment(value) {
    try {
      const url = new URL(value, window.location.origin);
      return `${url.origin}${url.pathname}`;
    } catch {
      return String(value).split(/[?#]/)[0];
    }
  }

  function gaPayloadForConsent(payload, consenting) {
    if (consenting) {
      return { ...payload };
    }
    const clean = {};
    Object.entries(payload || {}).forEach(([key, value]) => {
      if (GA_NON_CONSENTING_DROP_KEY.test(key)) {
        return;
      }
      if (typeof value === "string") {
        const urlLike =
          /^(?:https?:\/\/|\/)/.test(value) || value.includes("://");
        const carriesQueryAttribution =
          /[?&#](?:utm_|first_touch_|ref(?:_id)?=|scenario|prefill|context=|billing|variant=)/i.test(
            value,
          );
        clean[key] =
          (urlLike || carriesQueryAttribution) && /[?#]/.test(value)
            ? stripQueryAndFragment(value)
            : value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        clean[key] = value;
      }
      // Non-primitive values never ride a non-consenting GA ping.
    });
    return clean;
  }

  function trackLandingEvent(eventName, payload = {}) {
    const consenting = allowsContinuityCookies();
    if (!consenting) {
      // Declined or absent consent attaches no variant or experiment
      // identity, stored or passed in, to either sender.
      payload = { ...payload };
      delete payload.hero_variant;
      delete payload.exp2_variant;
      delete payload.variant;
      delete payload.experiment_arm;
      delete payload.experiment_post_id;
      delete payload.experiment_block_id;
    } else if (pageDefinedAttribution().variant || isTestCampaignLink()) {
      // Page-arm page (for example /calm/) and any frozen
      // test-campaign link on either arm: stale exp2 and hero props
      // from earlier homepage experiments never ride these events.
      payload = { ...payload };
      if (pageDefinedAttribution().variant) {
        payload.variant = pageDefinedAttribution().variant;
      }
      delete payload.hero_variant;
      delete payload.exp2_variant;
      const testIdentity = testLinkIdentity();
      if (testIdentity) {
        payload = { ...payload, ...testIdentity };
      }
    } else if (
      (window.__heroVariant === "A" || window.__heroVariant === "B") &&
      payload.hero_variant === undefined
    ) {
      payload = { ...payload, hero_variant: window.__heroVariant };
    }

    if (typeof window.liaisonPostHogCapture === "function") {
      window.liaisonPostHogCapture(eventName, payload);
    }

    // GA and GTM send nothing without continuity consent. The
    // consent-denied cookieless ping is suppressed in code, not
    // merely stripped, so the banner promise holds literally.
    if (!consenting || typeof window.gtag !== "function") {
      return;
    }

    window.gtag("event", eventName, {
      ...gaPayloadForConsent(payload, consenting),
      transport_type: "beacon",
    });
  }

  window.liaisonTrackLandingEvent = trackLandingEvent;

  function readCookieValues(name) {
    try {
      // Duplicate cookies (root domain plus host-only) both appear with
      // no domain label and browser defined order. Readers decide over
      // the full set, never first match, so order cannot flip consent.
      return document.cookie
        .split(";")
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith(`${name}=`))
        .map((entry) => {
          const raw = entry.split("=").slice(1).join("=");
          try {
            return decodeURIComponent(raw);
          } catch {
            return raw;
          }
        });
    } catch {
      return [];
    }
  }

  function readCookie(name) {
    const values = readCookieValues(name);
    return values.length ? values[0] : "";
  }

  function deleteHostOnlyCookie(name) {
    const expired = "Thu, 01 Jan 1970 00:00:00 GMT";
    document.cookie = `${name}=; expires=${expired}; path=/; SameSite=Lax; secure`;
    document.cookie = `${name}=; expires=${expired}; path=/; SameSite=Lax`;
  }

  function isProductionHost() {
    const host =
      window.location && window.location.hostname
        ? window.location.hostname
        : "";
    return host === "liaisonreply.com" || host.endsWith(".liaisonreply.com");
  }

  function writeCookie(name, value, days = 30) {
    const expires = new Date(Date.now() + days * 86400000).toUTCString();
    document.cookie = `${name}=${
      encodeURIComponent(value)
    }; expires=${expires}; path=/; domain=${ROOT_COOKIE_DOMAIN}; SameSite=Lax; secure`;
  }

  function deleteCookie(name) {
    const expired = "Thu, 01 Jan 1970 00:00:00 GMT";
    const variants = [
      `expires=${expired}; path=/; domain=${ROOT_COOKIE_DOMAIN}; SameSite=Lax; secure`,
      `expires=${expired}; path=/; domain=${ROOT_COOKIE_DOMAIN}; SameSite=Lax`,
      `expires=${expired}; path=/; SameSite=Lax; secure`,
      `expires=${expired}; path=/; SameSite=Lax`,
    ];

    variants.forEach((attributes) => {
      document.cookie = `${name}=; ${attributes}`;
    });
  }

  // Consent source of truth is the root domain cookie only. A
  // localStorage copy is still written as a mirror but never read back
  // to authorize tracking or transport: if the cookie is absent,
  // expired, or blocked, consent is absent and the banner may reappear.
  // Privacy wins over continuity, and apex and www cannot diverge.
  function readConsent() {
    const values = readCookieValues(COOKIE_CONSENT_KEY);
    let granted = null;
    let grantedEpoch = null;
    let sawAbsent = false;
    for (const cookieVal of values) {
      let parsed = null;
      try {
        parsed = JSON.parse(cookieVal);
      } catch {
        // Recover cleanly from a malformed cookie value.
      }
      if (!parsed || typeof parsed !== "object") {
        sawAbsent = true;
      } else if (parsed.continuity === false) {
        // Any explicit decline among duplicates wins, in any order.
        return parsed;
      } else if (parsed.continuity === true) {
        // String epoch only, matching the app parser: a
        // non-string epoch cannot bind consent.
        const epoch =
          typeof parsed.consentEpoch === "string" && parsed.consentEpoch
            ? parsed.consentEpoch
            : typeof parsed.updatedAt === "string" && parsed.updatedAt
              ? parsed.updatedAt
              : null;
        if (!epoch) {
          sawAbsent = true;
        } else if (grantedEpoch && grantedEpoch !== epoch) {
          // Granted duplicates from different consent writes cannot be
          // attributed to one decision.
          sawAbsent = true;
        } else {
          granted = parsed;
          grantedEpoch = epoch;
        }
      } else {
        sawAbsent = true;
      }
    }
    return granted && !sawAbsent ? granted : null;
  }

  function writeConsent(consent) {
    const serialized = JSON.stringify(consent);
    safeSet(COOKIE_CONSENT_KEY, serialized);
    writeCookie(COOKIE_CONSENT_KEY, serialized, 180);
    if (readCookieValues(COOKIE_CONSENT_KEY).includes(serialized)) {
      // Root domain write landed: remove any host-only variant so a
      // stale duplicate can never shadow or contradict the root value.
      deleteHostOnlyCookie(COOKIE_CONSENT_KEY);
      return;
    }
    if (isProductionHost()) {
      // Never fall back to host-only on production hosts: a host-only
      // consent cookie on apex or www would diverge from the root
      // domain decision the app reads. The banner may reappear instead.
      return;
    }
    // Root domain cookie rejected on a non-production host such as
    // localhost: fall back to a host-only consent cookie so the choice
    // still sticks on that host. It can only narrow continuity to one
    // host, never widen it across hosts.
    const expires = new Date(Date.now() + 180 * 86400000).toUTCString();
    const secure =
      window.location && window.location.protocol === "https:"
        ? "; secure"
        : "";
    document.cookie = `${COOKIE_CONSENT_KEY}=${
      encodeURIComponent(serialized)
    }; expires=${expires}; path=/; SameSite=Lax${secure}`;
  }

  function toGoogleConsentState(continuityEnabled) {
    return {
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
      analytics_storage: continuityEnabled ? "granted" : "denied",
    };
  }

  function updateGoogleConsent(continuityEnabled) {
    if (typeof window.gtag !== "function") {
      return;
    }

    // url_passthrough is consent dynamic: false unless continuity
    // consent is granted, so a decliner click never carries GA
    // attribution across domains in the destination URL. The head
    // bootstraps set the same value before GTM loads; this keeps it
    // correct when consent changes in the banner.
    const urlPassthrough = continuityEnabled === true;
    if (window.__liaisonUrlPassthrough !== urlPassthrough) {
      window.__liaisonUrlPassthrough = urlPassthrough;
      window.gtag("set", "url_passthrough", urlPassthrough);
    }

    const nextAnalyticsState = continuityEnabled ? "granted" : "denied";
    if (window.__liaisonGoogleConsentState === nextAnalyticsState) {
      return;
    }

    window.__liaisonGoogleConsentState = nextAnalyticsState;
    window.gtag("consent", "update", toGoogleConsentState(continuityEnabled));
    if (
      continuityEnabled &&
      typeof window.__liaisonLoadGtm === "function"
    ) {
      // Arm pages defer the GTM script itself until consent is
      // granted, so no GTM or GA request fires pre-consent there.
      window.__liaisonLoadGtm();
    }
  }

  function syncClarityConsent(continuityEnabled) {
    const enabled = continuityEnabled === true;

    if (typeof window.syncLiaisonClarity === "function") {
      window.syncLiaisonClarity(enabled);
      return;
    }

    if (!enabled) {
      if (typeof window.clarity === "function") {
        try {
          window.clarity("consent", false);
        } catch {
          // Ignore Clarity revoke failures.
        }
      }
      window.__liaisonClarityConsent = false;
      return;
    }

    if (!window.__liaisonClarityLoaded) {
      window.__liaisonClarityLoaded = true;
      (function (c, l, a, r, i, t, y) {
        c[a] =
          c[a] ||
          function () {
            (c[a].q = c[a].q || []).push(arguments);
          };
        if (!l.querySelector(`script[src*="clarity.ms/tag/${i}"]`)) {
          t = l.createElement(r);
          t.async = 1;
          t.src = `https://www.clarity.ms/tag/${i}?ref=bwt`;
          y = l.getElementsByTagName(r)[0];
          y.parentNode.insertBefore(t, y);
        }
      })(window, document, "clarity", "script", CLARITY_PROJECT_ID);
    }

    if (
      typeof window.clarity === "function" &&
      window.__liaisonClarityConsent !== true
    ) {
      try {
        window.clarity("consent", true);
      } catch {
        // Ignore Clarity consent failures.
      }
    }
    window.__liaisonClarityConsent = true;
  }

  function allowsContinuityCookies(consent = readConsent()) {
    return consent?.continuity === true;
  }

  function clearContinuityStorage() {
    safeRemove(ATTR_STORAGE_KEY);
    safeRemove(AUTH_HINT_KEY);
    // Declining consent deletes the stored landing identity too, so a
    // decliner is never tracked and a later re-grant starts fresh.
    safeRemove(LANDING_DISTINCT_ID_KEY);
    // Declining also removes any stored PostHog session id, so a
    // decliner session is in-memory per page load only.
    try {
      window.sessionStorage.removeItem("liaison_posthog_session");
    } catch {
      // Ignore storage failures.
    }
    deleteCookie(LANDING_TRANSPORT_COOKIE_NAME);
    // The attribution and auth hint cookie mirrors go too, not just
    // their localStorage copies, so no stale mirror survives decline.
    deleteCookie(ATTR_STORAGE_KEY);
    deleteCookie(AUTH_HINT_KEY);
    ANALYTICS_COOKIE_NAMES.forEach(deleteCookie);
  }

  function currentQueryAttribution() {
    const params = new URLSearchParams(window.location.search);
    const next = {};

    [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "ref_id",
      "scenario_id",
      "prefill",
      "variant",
      "billing_interval",
    ].forEach((key) => {
      const value = params.get(key);
      if (value) {
        next[key] = value;
      }
    });

    return next;
  }

  // Page-defined attribution: an experiment landing page declares its
  // own arm identity on one [data-page-attribution] element (variant
  // plus campaign UTMs) instead of hardcoding attribution into CTA
  // hrefs. Raw hrefs stay plain, so a copied or no-script link
  // carries nothing. These values are read only inside
  // currentAttribution, which returns nothing without granted
  // continuity consent, so a decliner stores and carries none of it.
  // Pages without the element (the homepage included) are inert.
  function pageDefinedAttribution() {
    const el =
      typeof document.querySelector === "function"
        ? document.querySelector("[data-page-attribution]")
        : null;
    if (!el || typeof el.getAttribute !== "function") {
      return {};
    }
    const next = {};
    [
      ["data-variant", "variant", 40],
      ["data-utm-source", "utm_source", 120],
      ["data-utm-medium", "utm_medium", 120],
      ["data-utm-campaign", "utm_campaign", 120],
      ["data-utm-term", "utm_term", 120],
      ["data-utm-content", "utm_content", 120],
    ].forEach(([attr, key, maxLen]) => {
      const raw = el.getAttribute(attr);
      if (raw && raw.trim()) {
        next[key] = raw.trim().slice(0, maxLen);
      }
    });
    return next;
  }

  function currentAttribution() {
    // No consent, no attribution: declined or absent consent returns
    // nothing, never the query string. A decline in this load also
    // suppresses attribution after a same-load re-grant.
    if (attributionSuppressedThisLoad || !allowsContinuityCookies()) {
      return {};
    }

    const fromQuery = currentQueryAttribution();

    const candidates = [];
    const stored = safeGet(ATTR_STORAGE_KEY);
    if (stored) {
      candidates.push(stored);
    }
    const cookieVal = readCookie(ATTR_STORAGE_KEY);
    if (cookieVal) {
      candidates.push(cookieVal);
    }

    // Attribution policy, written down because the experiment read
    // depends on it:
    // 1. Consent first. Declined, absent, or same-load-suppressed
    //    consent returns nothing above, whatever is stored or tagged.
    // 2. Page-arm wins the arm. On a page that declares its own
    //    variant (data-page-attribution, today /calm/), that variant
    //    is the current assignment and beats both stored attribution
    //    and a stray variant query value, so a returning visitor
    //    from an old campaign still counts for the arm they landed
    //    on. The page campaign defaults also beat stored values.
    // 3. Tagged query wins the traffic labels. A deliberate tagged
    //    arrival (utm_source, utm_medium, utm_campaign, utm_content)
    //    beats the page defaults, so a test link keeps its source
    //    and campaign. It never relabels the variant on a page-arm
    //    page (rule 2).
    // 4. Stored first touch is preserved, not overwritten silently.
    //    When the page arm overrides stored values, the stored
    //    variant and UTMs are kept in separate first_touch_* fields
    //    (existing first_touch_* values are never replaced), so the
    //    genuine earlier touch stays readable beside the current
    //    arm. captureAttribution persists the merged result, so a
    //    later Home or Pricing conversion still counts for this arm.
    // 5. No page arm, no change. Pages without data-page-attribution
    //    (homepage arm A included) keep the original order: stored
    //    attribution, then the current query wins.
    const fromPage = pageDefinedAttribution();
    for (let i = 0; i < candidates.length; i += 1) {
      try {
        const parsed = JSON.parse(candidates[i]);
        if (parsed && typeof parsed === "object") {
          if (!fromPage.variant) {
            return {
              ...fromPage,
              ...parsed,
              ...fromQuery,
              ...(testLinkIdentity() || {}),
            };
          }
          const merged = { ...parsed, ...fromPage, ...fromQuery };
          merged.variant = fromPage.variant;
          const firstTouch = {};
          [
            ["variant", "first_touch_variant"],
            ["utm_source", "first_touch_utm_source"],
            ["utm_medium", "first_touch_utm_medium"],
            ["utm_campaign", "first_touch_utm_campaign"],
            ["utm_content", "first_touch_utm_content"],
          ].forEach(([key, firstTouchKey]) => {
            if (parsed[firstTouchKey]) {
              firstTouch[firstTouchKey] = parsed[firstTouchKey];
            } else if (
              parsed[key] &&
              parsed[key] !== merged[key]
            ) {
              firstTouch[firstTouchKey] = parsed[key];
            }
          });
          return { ...merged, ...firstTouch, ...(testLinkIdentity() || {}) };
        }
      } catch {
        // Recover cleanly from malformed attribution storage or cookie values.
      }
    }

    const testIdentity = testLinkIdentity() || {};
    if (fromPage.variant) {
      return {
        ...fromPage,
        ...fromQuery,
        ...testIdentity,
        variant: fromPage.variant,
      };
    }
    return { ...fromPage, ...fromQuery, ...testIdentity };
  }

  function captureAttribution(extra = {}) {
    if (attributionSuppressedThisLoad || !allowsContinuityCookies()) {
      return;
    }

    const next = { ...currentAttribution(), ...extra };
    if (Object.keys(next).length > 0) {
      const serialized = JSON.stringify(next);
      safeSet(ATTR_STORAGE_KEY, serialized);
      writeCookie(ATTR_STORAGE_KEY, serialized, 30);
    }
  }

  function hasSessionHint() {
    const params = new URLSearchParams(window.location.search);
    const session = params.get("session");

    if (session === "1") {
      if (allowsContinuityCookies()) {
        safeSet(AUTH_HINT_KEY, "1");
        writeCookie(AUTH_HINT_KEY, "1", 14);
      }
      return true;
    }

    if (session === "0") {
      if (allowsContinuityCookies()) {
        safeSet(AUTH_HINT_KEY, "0");
        writeCookie(AUTH_HINT_KEY, "0", 1);
      }
      return false;
    }

    if (!allowsContinuityCookies()) {
      return false;
    }

    return safeGet(AUTH_HINT_KEY) === "1" || readCookie(AUTH_HINT_KEY) === "1";
  }

  function stripAttributionParams(url) {
    if (!attributionSuppressedThisLoad && allowsContinuityCookies()) {
      return;
    }
    ATTRIBUTION_PARAM_KEYS.forEach((key) => url.searchParams.delete(key));
  }

  function buildAppUrl(path, extraParams = {}) {
    const url = new URL(path, APP_ORIGIN);
    stripAttributionParams(url);
    const attribution = { ...currentAttribution() };
    delete attribution.billing_interval;
    const merged = { ...attribution, ...extraParams };
    // Data-attribute params ride extraParams, so attribution keys
    // there (scenario_id, scenario_surface) must drop too when
    // consent is not granted or this load is suppressed. Visitor
    // choices stay: prefill_*, context, and billing_interval.
    if (attributionSuppressedThisLoad || !allowsContinuityCookies()) {
      ATTRIBUTION_PARAM_KEYS.forEach((key) => delete merged[key]);
    }
    Object.entries(merged).forEach(([key, value]) => {
      if (value) {
        url.searchParams.set(key, String(value));
      }
    });
    return url.toString();
  }

  function getLinkExtraParams(link) {
    const extraParams = {};
    const billingInterval = link.getAttribute("data-billing-interval");

    if (billingInterval === "month" || billingInterval === "year") {
      extraParams.billing_interval = billingInterval;
    }

    const prefillMap = [
      ["data-prefill-message", "prefill_message", 1200],
      ["data-prefill-context", "prefill_context", 600],
      ["data-prefill-intent", "prefill_intent", 120],
      ["data-prefill-tone", "prefill_tone", 120],
      ["data-context", "context", 80],
      ["data-scenario-id", "scenario_id", 120],
      ["data-scenario-surface", "scenario_surface", 80],
      ["data-variant", "variant", 40],
    ];

    prefillMap.forEach(([attr, paramKey, maxLen]) => {
      const raw = link.getAttribute(attr);
      if (raw && raw.trim()) {
        extraParams[paramKey] = raw.trim().slice(0, maxLen);
      }
    });

    return extraParams;
  }

  function sanitizeDestinationForAnalytics(href) {
    if (!href) {
      return "";
    }

    try {
      const url = new URL(href, window.location.origin);
      url.searchParams.delete("prefill_message");
      url.searchParams.delete("prefill_context");
      url.searchParams.delete(LANDING_DISTINCT_ID_PARAM);
      return url.toString();
    } catch {
      return String(href).split("?")[0];
    }
  }

  function formatUpdatedAt(value) {
    if (!value) {
      return "";
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      return "";
    }

    return parsed.toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  }

  function renderCookiePreferenceUI(consent = readConsent(), options = {}) {
    const status = document.querySelector("[data-cookie-preference-status]");
    const summary = document.querySelector("[data-cookie-preference-summary]");
    const meta = document.querySelector("[data-cookie-preference-meta]");
    const feedback = document.querySelector("[data-cookie-feedback]");
    const hasSavedPreference = Boolean(consent);
    const continuityEnabled = consent?.continuity === true;
    const updatedAt = formatUpdatedAt(consent?.updatedAt);

    if (status) {
      status.textContent = hasSavedPreference
        ? continuityEnabled
          ? "Continuity cookies are active."
          : "Only necessary site storage is active."
        : "No optional cookie preference has been saved yet.";
    }

    if (summary) {
      summary.textContent = hasSavedPreference
        ? continuityEnabled
          ? "Analytics are on. If you create an account, this visit connects to it so we can see what actually helps."
          : "Nothing connects. We only get anonymous per-page counts, with no ID stored and URLs stripped of query details."
        : "Accept and analytics show us how people find Liaison Reply. Decline and nothing connects.";
    }

    if (meta) {
      meta.textContent = hasSavedPreference
        ? updatedAt
          ? `Last updated ${updatedAt}.`
          : "Your preference is saved for this browser and shared across liaisonreply.com when supported."
        : "Until you choose, optional analytics cookies remain off by default.";
    }

    document.querySelectorAll("[data-cookie-action]").forEach((control) => {
      const action = control.getAttribute("data-cookie-action");
      const selected = hasSavedPreference
        ? (action === "accept-all" && continuityEnabled) ||
          (action === "necessary-only" && !continuityEnabled)
        : false;

      control.setAttribute("aria-pressed", selected ? "true" : "false");
      control.classList.toggle("is-selected", selected);
    });

    if (feedback && typeof options.feedback === "string") {
      feedback.textContent = options.feedback;
      feedback.hidden = options.feedback.length === 0;

      if (options.focusFeedback && !feedback.hidden) {
        feedback.setAttribute("tabindex", "-1");
        feedback.focus();
      }
    }
  }

  function hydrateSessionButtons() {
    const active = hasSessionHint();

    document.querySelectorAll("[data-session-primary]").forEach((link) => {
      const authText = link.getAttribute("data-auth-text") || "Start Free";
      const sessionText = link.getAttribute("data-session-text") ||
        "Open Liaison Reply";
      const authPath = link.getAttribute("data-auth-path") || "/auth/register";
      const sessionPath = link.getAttribute("data-session-path") || "/chat";
      const extraParams = getLinkExtraParams(link);

      link.textContent = active ? sessionText : authText;
      link.setAttribute(
        "href",
        buildAppUrl(active ? sessionPath : authPath, extraParams),
      );
    });

    document.querySelectorAll("[data-session-secondary]").forEach((link) => {
      const authText = link.getAttribute("data-auth-text") || "";
      const sessionText = link.getAttribute("data-session-text") ||
        link.textContent.trim() || "New Thread";
      const authPath = link.getAttribute("data-auth-path") || "/auth/register";
      const sessionPath = link.getAttribute("data-session-path") ||
        "/chat?new_thread=1";
      const extraParams = getLinkExtraParams(link);

      if (active) {
        link.textContent = sessionText;
        link.setAttribute("href", buildAppUrl(sessionPath, extraParams));
        link.hidden = false;
        link.classList.remove("is-hidden");
        return;
      }

      link.setAttribute("href", buildAppUrl(authPath, extraParams));

      if (authText) {
        link.textContent = authText;
        link.hidden = false;
        link.classList.remove("is-hidden");
      } else {
        link.hidden = true;
        link.classList.add("is-hidden");
      }
    });
  }

  function hydrateAppLinks() {
    const active = hasSessionHint();

    const attribution = currentAttribution();
    document
      .querySelectorAll('a[href^="' + APP_ORIGIN + '"]')
      .forEach((link) => {
        if (
          link.hasAttribute("data-app-link") ||
          link.hasAttribute("data-session-primary") ||
          link.hasAttribute("data-session-secondary")
        ) {
          return;
        }

        const baseHref = link.dataset.baseHref || link.getAttribute("href");
        if (!baseHref) {
          return;
        }
        link.dataset.baseHref = baseHref;

        try {
          const url = new URL(baseHref);
          stripAttributionParams(url);
          const linkBillingInterval = link.getAttribute("data-billing-interval");
          const allowBilling =
            linkBillingInterval === "month" || linkBillingInterval === "year";
          Object.entries(attribution).forEach(([key, value]) => {
            if (key === "billing_interval" && !allowBilling) {
              return;
            }
            if (value && !url.searchParams.has(key)) {
              url.searchParams.set(key, String(value));
            }
          });
          link.setAttribute("href", url.toString());
        } catch {
          // Leave malformed hrefs untouched.
        }
      });

    document.querySelectorAll("[data-app-link]").forEach((link) => {
      const authPath = link.getAttribute("data-auth-path") || "/auth/register";
      const sessionPath = link.getAttribute("data-session-path") || "/chat";
      const extraParams = getLinkExtraParams(link);

      link.setAttribute(
        "href",
        buildAppUrl(active ? sessionPath : authPath, extraParams),
      );
    });
  }

  function initPricingSectionTracking() {
    const pricingSection = document.querySelector("[data-pricing-section]");
    if (!pricingSection || pricingSection.dataset.pricingTracked === "true") {
      return;
    }

    pricingSection.dataset.pricingTracked = "true";

    const sessionState = hasSessionHint() ? "active" : "anonymous";

    const emitPricingViewed = () => {
      trackLandingEvent("landing_pricing_viewed", {
        cta_surface: "pricing-section",
        session_state: sessionState,
      });
    };

    if (typeof window.IntersectionObserver !== "function") {
      emitPricingViewed();
      return;
    }

    const observer = new window.IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) {
            return;
          }

          emitPricingViewed();
          observer.disconnect();
        });
      },
      {
        threshold: 0.1,
      },
    );

    observer.observe(pricingSection);
  }

  function initDemoTracking() {
    const demo = document.getElementById("interactive-demo");
    if (!demo || demo.dataset.demoTracked === "true") return;
    demo.dataset.demoTracked = "true";
    const emit = () => trackLandingEvent("landing_demo_viewed", {
      surface: "interactive-demo",
      session_state: hasSessionHint() ? "active" : "anonymous",
    });
    if (typeof window.IntersectionObserver !== "function") {
      emit();
      return;
    }
    const observer = new window.IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        emit();
        observer.disconnect();
      }
    }, { threshold: 0.1 });
    observer.observe(demo);
  }

  // Funnel Lane B, consenting visitors only: at app link activation
  // time, and only when continuity consent is granted in the root domain
  // cookie, set a short lived root domain transport cookie carrying the
  // anonymous landing distinct_id so the app can merge landing and app
  // events into one PostHog person after sign-in. Cookie transport
  // replaces the URL param: a crafted link cannot plant an id, and the
  // id never appears in URLs, logs, referrers, or copied links. The
  // href is never mutated to carry the id. Declined or absent consent,
  // or no stored id because the sender was blocked, deletes any existing
  // transport cookie and sets nothing. No PII is transported.
  function landingDistinctIdForHandoff() {
    if (!allowsContinuityCookies()) {
      return null;
    }
    const stored = safeGet(LANDING_DISTINCT_ID_KEY);
    return stored && LANDING_DISTINCT_ID_PATTERN.test(stored) ? stored : null;
  }

  function initLandingIdentityHandoff() {
    const onActivate = (event) => {
      // Left click (button 0) and middle click (auxclick button 1) only.
      // Right click and other aux buttons never transport.
      if (event.type === "click" && event.button !== 0) {
        return;
      }
      if (event.type === "auxclick" && event.button !== 1) {
        return;
      }
      const target = event.target;
      const link =
        target && typeof target.closest === "function"
          ? target.closest("a")
          : null;
      if (!link) {
        return;
      }
      const href = link.getAttribute("href") || "";
      let url;
      try {
        url = new URL(href, window.location.origin);
      } catch {
        return;
      }
      // Exact origin match: lookalike hosts that merely start with the
      // app origin string never trigger transport.
      if (url.origin !== APP_ORIGIN) {
        return;
      }
      // Strip a legacy or crafted transport param without using it, so
      // it cannot ride into app logs. Otherwise the href is untouched.
      if (url.searchParams.has(LANDING_DISTINCT_ID_PARAM)) {
        url.searchParams.delete(LANDING_DISTINCT_ID_PARAM);
        link.setAttribute("href", url.toString());
      }
      try {
        const landingDistinctId = landingDistinctIdForHandoff();
        if (landingDistinctId) {
          writeCookie(
            LANDING_TRANSPORT_COOKIE_NAME,
            landingDistinctId,
            LANDING_TRANSPORT_COOKIE_DAYS,
          );
          if (
            readCookieValues(LANDING_TRANSPORT_COOKIE_NAME).includes(
              landingDistinctId,
            )
          ) {
            deleteHostOnlyCookie(LANDING_TRANSPORT_COOKIE_NAME);
          }
        } else {
          deleteCookie(LANDING_TRANSPORT_COOKIE_NAME);
        }
      } catch {
        // Transport must never break navigation.
      }
    };
    document.addEventListener("click", onActivate, true);
    document.addEventListener("auxclick", onActivate, true);
  }

  function initCtaTracking() {
    document.querySelectorAll("[data-cta-surface]").forEach((link) => {
      if (link.dataset.ctaTracked === "true") {
        return;
      }

      link.dataset.ctaTracked = "true";
      link.addEventListener("click", () => {
        const href = link.getAttribute("href") || "";
        const safeDestination = sanitizeDestinationForAnalytics(href);
        const billingInterval = link.getAttribute("data-billing-interval") ||
          undefined;
        const ctaSurface = link.getAttribute("data-cta-surface") || "unknown";
        const ctaLabel = link.getAttribute("data-cta-label") ||
          link.textContent.trim() || "cta";
        const sessionState = hasSessionHint() ? "active" : "anonymous";

        if (billingInterval === "month" || billingInterval === "year") {
          captureAttribution({ billing_interval: billingInterval });

          trackLandingEvent("landing_interval_selected", {
            cta_surface: ctaSurface,
            cta_label: ctaLabel,
            billing_interval: billingInterval,
            destination_path: safeDestination,
            session_state: sessionState,
          });
        }

        if (link.getAttribute("data-demo-prefill-cta") === "true") {
          trackLandingEvent("landing_demo_prefill_cta_clicked", {
            cta_surface: ctaSurface,
            context: link.getAttribute("data-context") || undefined,
            scenario_id: link.getAttribute("data-scenario-id") || undefined,
            prefill_intent: link.getAttribute("data-prefill-intent") || undefined,
            prefill_tone: link.getAttribute("data-prefill-tone") || undefined,
            has_custom_text: link.getAttribute("data-has-custom-text") === "true",
            session_state: sessionState,
          });
        }

        trackLandingEvent("landing_cta_clicked", {
          cta_surface: ctaSurface,
          cta_label: ctaLabel,
          billing_interval: billingInterval,
          destination_path: safeDestination,
          session_state: sessionState,
        });
      });
    });
  }

  // Lets a page hide fixed elements that would sit under the consent
  // banner (the /calm/ sticky CTA) and reserve bottom room while the
  // banner is up. Pages with no CSS for the class are unaffected.
  function setCookieBannerVisibleClass(visible) {
    const body = document.body;
    if (body && body.classList && typeof body.classList.toggle === "function") {
      body.classList.toggle("liaison-cookie-banner-visible", visible === true);
    }
  }

  // Experiment identity stored under granted consent, for the
  // withdrawal event below when the current page is not itself a
  // qualifying test link (for example decline in cookie settings
  // on a later organic load). Values are validated against the
  // frozen schema; anything else is dropped, never echoed.
  function storedExperimentIdentity() {
    const candidates = [
      safeGet(ATTR_STORAGE_KEY),
      readCookie(ATTR_STORAGE_KEY),
    ];
    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      try {
        const parsed = JSON.parse(candidate);
        if (
          parsed &&
          (parsed.experiment_arm === "a" ||
            parsed.experiment_arm === "b") &&
          /^[a-z0-9][a-z0-9_-]{0,63}$/.test(
            parsed.experiment_post_id || "",
          ) &&
          /^[a-z0-9][a-z0-9_-]{0,31}$/.test(
            parsed.experiment_block_id || "",
          )
        ) {
          return {
            experiment_arm: parsed.experiment_arm,
            experiment_post_id: parsed.experiment_post_id,
            experiment_block_id: parsed.experiment_block_id,
          };
        }
      } catch {
        // Malformed stored attribution carries no identity.
      }
    }
    return null;
  }

  // Withdrawal censoring, frozen rule (launch record): a visitor
  // who accepted and then declines has already fired a denominator
  // event under the stored lr_landing_ id. Destroying that id
  // without a censoring event would leave the old exposure in the
  // cohort as a silent failure, and a later re-accept would add a
  // second denominator row for the same human. So, while consent
  // is still granted and before any storage is cleared, emit
  // consent_withdrawn under the old consented distinct id, with
  // experiment arm, post, and block when the current link
  // qualifies or stored attribution carries them. The cohort
  // query censors that exposure when withdrawal lands inside the
  // 7-day window before any in-window signup; re-accept then
  // creates one new eligible exposure under a new id. A
  // never-consented decliner emits no withdrawal event: the
  // stripped decline count below is their only record, with no
  // arm identity. No stored id, no event: minting an identity
  // here just to destroy it would create a person with no
  // denominator to censor.
  // Direct withdrawal beacon for pages that load site.js without
  // landing-posthog.js (cookies.html is the live case: its cookie
  // settings decline destroyed the identity with no censoring
  // event, because the sender was absent). Same public project key
  // and capture endpoint as landing-posthog.js; payload is the
  // minimum the cohort query needs, under the old consented id
  // captured before any storage is cleared. No pageview, session,
  // or other sender surface is added to those pages, so their
  // pre-consent behaviour is unchanged: this fires only on a
  // decline transition out of granted consent, never for a
  // never-consented visitor.
  const POSTHOG_CAPTURE_URL = "https://us.i.posthog.com/capture/";
  const POSTHOG_API_KEY = "phc_KNoq3BA46Ao69GOxt6Y448otMgNgwVTcx7HkCwBDSjA";

  function sendConsentWithdrawnBeacon(oldDistinctId, props) {
    try {
      const body = JSON.stringify({
        api_key: POSTHOG_API_KEY,
        event: "consent_withdrawn",
        distinct_id: oldDistinctId,
        properties: {
          ...props,
          $process_person_profile: false,
          consent_continuity: true,
          landing_source: "landing_site",
          page_path: window.location.pathname || "/",
        },
        timestamp: props.withdrawn_at,
      });
      if (
        typeof window.navigator !== "undefined" &&
        typeof window.navigator.sendBeacon === "function"
      ) {
        try {
          const blob = new Blob([body], { type: "application/json" });
          if (window.navigator.sendBeacon(POSTHOG_CAPTURE_URL, blob)) {
            return;
          }
        } catch {
          // Fall through to fetch.
        }
      }
      if (typeof window.fetch === "function") {
        window
          .fetch(POSTHOG_CAPTURE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
            keepalive: true,
            mode: "cors",
          })
          .catch(() => {});
      }
    } catch {
      // Analytics must never break the decline path.
    }
  }

  function emitConsentWithdrawn(previous) {
    if (previous?.continuity !== true) {
      return;
    }
    const oldDistinctId = landingDistinctIdForHandoff();
    if (!oldDistinctId) {
      return;
    }
    const props = {
      ...(testLinkIdentity() || storedExperimentIdentity() || {}),
      consent_withdrawn: true,
      withdrawn_at: new Date().toISOString(),
    };
    if (typeof window.liaisonPostHogCapture === "function") {
      window.liaisonPostHogCapture("consent_withdrawn", props);
      return;
    }
    sendConsentWithdrawnBeacon(oldDistinctId, props);
  }

  function applyCookieConsent(continuityEnabled) {
    const previous = readConsent();
    const previousEpoch = previous
      ? typeof previous.consentEpoch === "string" && previous.consentEpoch
        ? previous.consentEpoch
        : typeof previous.updatedAt === "string" && previous.updatedAt
          ? previous.updatedAt
          : null
      : null;
    // Consent epoch binds app-side pending identity to the consent
    // decision that authorized capture. It is preserved when the same
    // continuity state is re-applied and minted fresh on every state
    // change, so decline then re-grant is a new epoch and any pending
    // id captured under the old epoch is dropped at merge.
    const consentEpoch =
      previous && previous.continuity === continuityEnabled && previousEpoch
        ? previousEpoch
        : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    const nextConsent = {
      necessary: true,
      continuity: continuityEnabled,
      consentEpoch,
      updatedAt: new Date().toISOString(),
    };

    if (!continuityEnabled) {
      // Before the consent cookie flips, before suppression, and
      // before clearContinuityStorage destroys the identity: the
      // withdrawal event must ride the old consented distinct id
      // while capture still sees granted consent.
      emitConsentWithdrawn(previous);
    }

    if (!continuityEnabled || previous?.continuity === false) {
      attributionSuppressedThisLoad = true;
    }

    if (continuityEnabled && previous?.continuity !== true) {
      // Clear pre-existing mirrors BEFORE the accept event fires.
      // Clearing after the event deleted the lr_landing_ id the
      // accept event had just minted and stored, orphaning the
      // denominator person from the transport id at click time.
      // Clearing first means the accept event mints the one stored
      // id that immediate click, reload, and later events all use.
      // Suppression above stays declined-only, so absent consent
      // then Accept still captures the current query below.
      clearContinuityStorage();
    }

    writeConsent(nextConsent);

    updateGoogleConsent(continuityEnabled);
    syncClarityConsent(continuityEnabled);
    trackLandingEvent("landing_cookie_action", {
      action: continuityEnabled ? "accept_all" : "necessary_only",
    });

    if (continuityEnabled) {
      // Symmetric denominator event for fresh accepters on a
      // qualifying test link, both arms. Prior-consent arrivals
      // fire it at sender load; the shared flag dedupes one load.
      // Decline then accept in one load still fires it, and accept
      // then decline then re-accept refires it (decline resets the
      // flag above): identity transport carries this accept id, so
      // the denominator row sits under the transportable identity
      // even though href attribution stays suppressed.
      if (
        testLinkIdentity() &&
        !window.__liaisonTestLandingViewedSent &&
        typeof window.liaisonPostHogCapture === "function"
      ) {
        window.__liaisonTestLandingViewedSent = true;
        window.liaisonPostHogCapture("test_landing_viewed", {
          ...testLinkIdentity(),
        });
      }
      captureAttribution();
    } else {
      clearContinuityStorage();
      // Decline destroys the stored landing identity and transport
      // cookie, so any denominator event already fired in this load
      // sits on an identity that can no longer be transported or
      // merged. Reset the once-per-load flag: a later re-accept in
      // this load must refire test_landing_viewed under the new
      // stored id, which is the transportable identity the cohort
      // query can actually join to signup. The earlier denominator
      // event is censored by the consent_withdrawn event emitted
      // above under the old id before destruction, not counted
      // through the new id and not left as a silent failure.
      window.__liaisonTestLandingViewedSent = false;
    }

    const banner = document.querySelector("[data-cookie-banner]");
    if (banner) {
      banner.hidden = true;
      banner.style.display = "none";
    }
    setCookieBannerVisibleClass(false);

    hydrateSessionButtons();
    hydrateAppLinks();
    renderCookiePreferenceUI(nextConsent, {
      feedback: continuityEnabled
        ? "Analytics are on, and if you create an account, this visit can connect to it. You can change this anytime in the cookie settings."
        : "Nothing connects now. Saved handoff details and optional analytics cookies have been cleared where supported. This takes effect right away.",
      focusFeedback: true,
    });
  }

  function initScrollToButtons() {
    const buttons = document.querySelectorAll('[data-scroll-to]');
    buttons.forEach((button) => {
      button.addEventListener('click', () => {
        const targetId = button.getAttribute('data-scroll-to');
        const target = document.getElementById(targetId);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    });
  }

  function initCookieControls() {
    const banner = document.querySelector("[data-cookie-banner]");
    const consent = readConsent();

    if (consent) {
      updateGoogleConsent(consent.continuity === true);
    } else if (
      typeof window.gtag === "function" &&
      window.__liaisonUrlPassthrough !== false
    ) {
      // Absent consent: passthrough stays false even on a page whose
      // bootstrap did not set it.
      window.__liaisonUrlPassthrough = false;
      window.gtag("set", "url_passthrough", false);
    }
    // Declined or absent consent syncs Clarity off at init, matching
    // the head bootstrap; only granted loads it.
    syncClarityConsent(consent?.continuity === true);

    if (banner) {
      if (consent) {
        banner.hidden = true;
        banner.style.display = "none";
        setCookieBannerVisibleClass(false);
      } else {
        banner.hidden = false;
        banner.style.display = "";
        setCookieBannerVisibleClass(true);
      }
    }

    renderCookiePreferenceUI(consent);

    document.querySelectorAll('[data-cookie-action="accept-all"]').forEach(
      (control) => {
        control.addEventListener("click", () => applyCookieConsent(true));
      },
    );

    document.querySelectorAll('[data-cookie-action="necessary-only"]').forEach(
      (control) => {
        control.addEventListener("click", () => applyCookieConsent(false));
      },
    );
  }

  function initFaqAccordion() {
    const toggles = document.querySelectorAll(".faq-toggle");
    if (toggles.length === 0) {
      return;
    }

    toggles.forEach((toggle) => {
      toggle.addEventListener("click", () => {
        const item = toggle.closest(".faq-item");
        if (!item) {
          return;
        }

        const panel = item.querySelector(".faq-panel");
        const icon = item.querySelector(".faq-icon");
        const isOpen = toggle.getAttribute("aria-expanded") === "true";

        if (isOpen) {
          toggle.setAttribute("aria-expanded", "false");
          panel.style.maxHeight = "0";
          panel.style.opacity = "0";
          if (icon) {
            icon.style.transform = "";
          }
        } else {
          toggle.setAttribute("aria-expanded", "true");
          panel.style.maxHeight = panel.scrollHeight + "px";
          panel.style.opacity = "1";
          if (icon) {
            icon.style.transform = "rotate(45deg)";
          }
        }
      });
    });
  }

  function initProPersonaSwitcher() {
    const switcher = document.querySelector("[data-persona-switcher]");
    if (!switcher) {
      return;
    }

    const PERSONA_PREVIEWS = {
      diplomat: {
        name: "The Diplomat",
        tagline: "Softens friction while keeping your ground intact.",
        tone: "Measured · Bridge-building",
        reply:
          "Fair point, and I want us aligned on ownership. Two handoffs shifted this week while we waited on final specs, which pushed the dates. I am taking point on the updated schedule and will send a clear owner list by 3pm today.",
        note:
          "Acknowledges their frustration without absorbing unfair blame, names the real blocker plainly, and restores calm leadership.",
      },
      charmer: {
        name: "The Charmer",
        tagline: "Adds warmth, ease, and an inviting next step.",
        tone: "Warm · disarming",
        reply:
          "Totally hear you, and nobody likes feeling like a timeline is drifting. Let me take the wheel on this one. I will pull everyone together, lock the exact dates, and walk you through the updated plan over a quick 10-minute call tomorrow.",
        note:
          "Lowers the emotional temperature immediately while stepping up with confident warmth and a clear invitation.",
      },
      closer: {
        name: "The Closer",
        tagline: "Cuts through tension toward a clear decision.",
        tone: "Direct · Decisive",
        reply:
          "Understood. Let us lock accountability today: I own delivery of phase two, and the revised date is Thursday at 4pm pending final asset sign-off by Tuesday noon. Reply confirmed and I will update the tracker now.",
        note:
          "Eliminates ambiguity in three sentences by assigning ownership, a concrete deadline, and one clear dependency.",
      },
      "cool-head": {
        name: "The Cool Head",
        tagline: "Keeps the reply steady when emotions run high.",
        tone: "Calm · Grounded",
        reply:
          "I hear the frustration about the timeline. Rather than going back and forth over text, let us look at the exact open items together. I will send a brief status list this afternoon with who owns each step and realistic dates.",
        note:
          "Refuses to match the heat of the incoming message, moving the conversation from tension back to verifiable facts.",
      },
    };

    const buttons = switcher.querySelectorAll("[data-persona-switch]");
    const nameEl = switcher.querySelector("[data-persona-name]");
    const taglineEl = switcher.querySelector("[data-persona-tagline]");
    const toneEl = switcher.querySelector("[data-persona-tone]");
    const replyEl = switcher.querySelector("[data-persona-reply]");
    const noteEl = switcher.querySelector("[data-persona-note]");
    const copyBtn = switcher.querySelector("[data-persona-copy]");
    const ctaLink = switcher.querySelector("[data-persona-cta]");
    let currentReplyText = PERSONA_PREVIEWS.diplomat.reply;

    function selectPersona(slug, shouldTrack) {
      const data = PERSONA_PREVIEWS[slug] || PERSONA_PREVIEWS.diplomat;
      const activeSlug = PERSONA_PREVIEWS[slug] ? slug : "diplomat";
      currentReplyText = data.reply;

      buttons.forEach((btn) => {
        const isSelected = btn.getAttribute("data-persona-switch") === activeSlug;
        btn.setAttribute("aria-selected", String(isSelected));
        btn.setAttribute("aria-pressed", String(isSelected));
      });

      if (nameEl) nameEl.textContent = data.name;
      if (taglineEl) taglineEl.textContent = data.tagline;
      if (toneEl) toneEl.textContent = data.tone;
      if (replyEl) replyEl.textContent = "\u201C" + data.reply + "\u201D";
      if (noteEl) noteEl.textContent = data.note;
      if (ctaLink) {
        const label = `Try ${data.name} in Liaison Reply`;
        ctaLink.textContent = `${label} \u2192`;
        ctaLink.setAttribute("data-cta-label", label);
        ctaLink.setAttribute("data-prefill-tone", data.name);
        hydrateAppLinks();
      }

      if (shouldTrack) {
        trackLandingEvent("landing_persona_previewed", {
          surface: "pro-persona-switcher",
          persona_slug: activeSlug,
          persona_name: data.name,
        });
      }
    }

    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(currentReplyText).catch(() => {});
        }
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy reply";
        }, 1500);
      });
    }

    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        selectPersona(btn.getAttribute("data-persona-switch"), true);
      });
    });

    selectPersona("diplomat", false);
  }

  function initHomePricingToggle() {
    const toggle = document.querySelector("[data-pricing-toggle]");
    if (!toggle) {
      return;
    }

    const yearBtn = toggle.querySelector('[data-billing-option="year"]');
    const monthBtn = toggle.querySelector('[data-billing-option="month"]');
    const amountEl = document.querySelector("[data-pro-price-amount]");
    const periodEl = document.querySelector("[data-pro-price-period]");
    const sublineEl = document.querySelector("[data-pro-price-subline]");
    const yearlyCta = document.querySelector('[data-cta-surface="pricing-yearly"]');
    const monthlyCta = document.querySelector('[data-cta-surface="pricing-monthly"]');

    function applyInterval(interval) {
      const isYear = interval !== "month";
      if (yearBtn) yearBtn.setAttribute("aria-pressed", String(isYear));
      if (monthBtn) monthBtn.setAttribute("aria-pressed", String(!isYear));

      if (amountEl) amountEl.textContent = isYear ? "$6.67" : "$7.99";
      if (periodEl) periodEl.textContent = "/mo";
      if (sublineEl) {
        sublineEl.textContent = isYear
          ? "Billed $79.99/yr (Save 17% vs. monthly)"
          : "Billed monthly at $7.99/mo · Switch to yearly anytime to save 17%";
      }

      if (yearlyCta && monthlyCta) {
        yearlyCta.classList.toggle("hidden", !isYear);
        monthlyCta.classList.toggle("hidden", isYear);
        yearlyCta.classList.add("btn-primary");
        monthlyCta.classList.add("btn-primary");
      }
    }

    if (yearBtn) {
      yearBtn.addEventListener("click", () => applyInterval("year"));
    }
    if (monthBtn) {
      monthBtn.addEventListener("click", () => applyInterval("month"));
    }
    applyInterval("year");
  }

  window.liaisonHydrateLinks = () => {
    hydrateSessionButtons();
    hydrateAppLinks();
  };

  initCookieControls();
  initScrollToButtons();
  initFaqAccordion();
  initProPersonaSwitcher();
  initHomePricingToggle();
  captureAttribution();
  hydrateSessionButtons();
  hydrateAppLinks();
  initPricingSectionTracking();
  initDemoTracking();
  initLandingIdentityHandoff();
  initCtaTracking();
})();
