(() => {
  const POSTHOG_API_KEY = "phc_KNoq3BA46Ao69GOxt6Y448otMgNgwVTcx7HkCwBDSjA";
  const POSTHOG_HOST = "https://us.i.posthog.com";
  const CONSENT_KEY = "liaison_cookie_consent";
  const DISTINCT_ID_KEY = "liaison_posthog_distinct_id";
  const QUARTILES = [25, 50, 75, 100];
  const SESSION_KEY = "liaison_posthog_session";
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const VITALS_MAX_VALUE_MS = 15 * 60 * 1000;
  const VITALS_FLUSH_MS = 5000;
  // Frozen variant experiment schema (launch record:
  // docs/experiment-calm-test-2026-12.md). Test links only:
  // utm_source=x, utm_medium=organic,
  // utm_campaign=calm_test_2026_12, utm_content=arm_a|arm_b,
  // utm_term=post_<post_id>__block_<block_id>.
  const TEST_CAMPAIGN = "calm_test_2026_12";
  const TEST_TERM_PATTERN =
    /^post_([a-z0-9][a-z0-9_-]{0,63})__block_([a-z0-9][a-z0-9_-]{0,31})$/;
  // Pre-consent PostHog allowlist: stripped ephemeral page count and
  // the decline decision count only. Every other event (session,
  // scroll, vitals, pageleave, CTA, pricing) is suppressed until
  // continuity consent is granted. No UTM, variant, experiment,
  // referrer, or stored identity rides the allowed counts.
  const PRE_CONSENT_ALLOWED = new Set(["$pageview", "landing_cookie_action"]);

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

  // Consent source of truth is the root domain cookie only. A
  // localStorage copy never authorizes a stored landing id: if the
  // cookie is absent, expired, or blocked, consent is absent and events
  // stay ephemeral. Privacy wins over continuity, and apex and www
  // cannot diverge.
  function readConsent() {
    const values = readCookieValues(CONSENT_KEY);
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

  function hasContinuityConsent() {
    return readConsent()?.continuity === true;
  }

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }

    return `id-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  const UUID_V7_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // Web analytics only builds sessions from time-ordered UUIDv7 session ids:
  // 48-bit millisecond timestamp, version 7, RFC 4122 variant, random rest.
  function uuidv7() {
    const bytes = new Uint8Array(16);
    try {
      window.crypto.getRandomValues(bytes);
    } catch {
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    let ms = Date.now();
    for (let i = 5; i >= 0; i -= 1) {
      bytes[i] = ms % 256;
      ms = Math.floor(ms / 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  // Consenting visitors get a namespaced anonymous id. The lr_landing_
  // prefix is the format contract with the app: the app only merges ids
  // in this anonymous format, never a bare UUID, which is the
  // identified-user format. Legacy unprefixed stored ids are replaced,
  // which orphans their earlier events from any future merge rather than
  // weakening that guard.
  const LANDING_DISTINCT_ID_PATTERN =
    /^lr_landing_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|id-\d+-[a-z0-9]{6,20})$/i;

  let ephemeralId = null;

  function distinctId(consenting = hasContinuityConsent()) {
    if (consenting) {
      let stored = safeGet(DISTINCT_ID_KEY);
      if (!stored || !LANDING_DISTINCT_ID_PATTERN.test(stored)) {
        stored = `lr_landing_${randomId()}`;
        safeSet(DISTINCT_ID_KEY, stored);
      }
      return stored;
    }

    if (!ephemeralId) {
      ephemeralId = randomId();
    }
    return ephemeralId;
  }

  let sessionMemory = null;
  let ephemeralSessionMemory = null;

  function readSessionRecord() {
    try {
      const raw = window.sessionStorage.getItem(SESSION_KEY);
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.id !== "string") {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function writeSessionRecord(record) {
    sessionMemory = record;
    try {
      window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(record));
    } catch {
      // Ignore storage failures.
    }
  }

  function clearStoredSessionRecord() {
    sessionMemory = null;
    try {
      window.sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Ignore storage failures.
    }
  }

  // Granted behavior: one session id per visit, stored in
  // sessionStorage so it survives same-tab navigation but never
  // crosses sessions, rotated after 30 minutes without an event.
  // Declined or absent consent: the session id is in-memory for this
  // page load only. It is never read from or written to
  // sessionStorage, any stored record from an earlier granted state
  // in this tab is removed and ignored, and the next page load gets
  // a fresh id, so decliner events cannot be joined across loads.
  function sessionId(consenting = hasContinuityConsent()) {
    const now = Date.now();
    if (!consenting) {
      clearStoredSessionRecord();
      if (
        ephemeralSessionMemory &&
        UUID_V7_PATTERN.test(ephemeralSessionMemory.id || "") &&
        now - (ephemeralSessionMemory.lastSeen || 0) < SESSION_TIMEOUT_MS
      ) {
        ephemeralSessionMemory = { id: ephemeralSessionMemory.id, lastSeen: now };
        return ephemeralSessionMemory.id;
      }
      ephemeralSessionMemory = { id: uuidv7(), lastSeen: now };
      return ephemeralSessionMemory.id;
    }
    ephemeralSessionMemory = null;
    const stored = readSessionRecord() || sessionMemory;
    if (
      stored &&
      UUID_V7_PATTERN.test(stored.id || "") &&
      now - (stored.lastSeen || 0) < SESSION_TIMEOUT_MS
    ) {
      const record = { id: stored.id, lastSeen: now };
      writeSessionRecord(record);
      return record.id;
    }
    const record = { id: uuidv7(), lastSeen: now };
    writeSessionRecord(record);
    return record.id;
  }

  function pagePath() {
    return window.location.pathname || "/";
  }

  function pageType(path) {
    if (path === "/scenarios/" || path === "/scenarios/index.html") {
      return "scenarios_hub";
    }
    if (path.startsWith("/scenarios/")) {
      return "scenario_guide";
    }
    if (path === "/" || path === "/index.html") {
      return "home";
    }
    return "landing";
  }

  function stripUrl(value) {
    try {
      return new URL(value, window.location.origin).pathname;
    } catch {
      return String(value).split(/[?#]/)[0];
    }
  }

  function sanitiseProps(props) {
    const clean = {};

    Object.entries(props || {}).forEach(([key, value]) => {
      if (typeof value === "string") {
        if (key.includes("path") || key.includes("url") || key === "href") {
          clean[key] = stripUrl(value);
        } else if (key === "cta_label") {
          clean[key] = value.trim().slice(0, 80);
        } else {
          clean[key] = value;
        }
      } else if (
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        clean[key] = value;
      } else if (
        key.startsWith("$web_vitals_") &&
        key.endsWith("_event") &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        clean[key] = value;
      }
    });

    return clean;
  }

  // Page-arm identity: a page that declares data-page-attribution
  // with data-variant (today /calm/, variant calm) is its own
  // experiment arm. For consenting visitors its events carry
  // variant from the page, and stale exp2 and hero variant values
  // from earlier homepage experiments are suppressed, never read,
  // so they cannot contaminate the arm read. Pages without the
  // declaration keep the exp2 and hero behaviour below unchanged.
  function pageDeclaredVariant() {
    try {
      const el =
        typeof document.querySelector === "function"
          ? document.querySelector("[data-page-attribution]")
          : null;
      const raw =
        el && typeof el.getAttribute === "function"
          ? el.getAttribute("data-variant")
          : null;
      return raw && raw.trim() ? raw.trim().slice(0, 40) : null;
    } catch {
      return null;
    }
  }

  // Round 6: declined or absent consent never reads the stored
  // variant keys (liaison_exp2_variant, liaison_hero_variant) and
  // attaches no variant to any event. A stored variant is continuity
  // state from an earlier granted visit; reading it for a decliner
  // would join their ephemeral events to that experiment assignment.
  // Granted consent may read and attach both variants as before,
  // except on a page-arm page, where they are suppressed above.
  function exp2Variant(consenting = hasContinuityConsent()) {
    if (!consenting) {
      return null;
    }
    const fromWindow =
      typeof window.__exp2Variant === "string" ? window.__exp2Variant : "";
    if (fromWindow === "A" || fromWindow === "B") {
      return fromWindow;
    }

    const stored = safeGet("liaison_exp2_variant");
    return stored === "A" || stored === "B" ? stored : null;
  }

  function heroVariant(consenting = hasContinuityConsent()) {
    if (!consenting) {
      return null;
    }
    const fromWindow =
      typeof window.__heroVariant === "string" ? window.__heroVariant : "";
    if (fromWindow === "A" || fromWindow === "B") {
      return fromWindow;
    }

    const stored = safeGet("liaison_hero_variant");
    return stored === "A" || stored === "B" ? stored : null;
  }

  // Non-consenting events carry no query string or fragment in the
  // page URL or referrer: origin plus pathname only. Granted events
  // keep the full URL and referrer, stated in the PR body, because
  // continuity consent covers that attribution.
  function stripQueryAndFragment(value) {
    if (!value) {
      return undefined;
    }
    try {
      const url = new URL(value, window.location.origin);
      return `${url.origin}${url.pathname}`;
    } catch {
      return String(value).split(/[?#]/)[0] || undefined;
    }
  }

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
    const path = pagePath();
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

  function currentUtm() {
    const params = new URLSearchParams(window.location.search);
    const out = {};
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach((key) => {
      const value = params.get(key);
      if (value) {
        out["$" + key] = value;
      }
    });
    return out;
  }

  function capture(eventName, props = {}, options = {}) {
    try {
      const consenting = hasContinuityConsent();
      if (!consenting && !PRE_CONSENT_ALLOWED.has(eventName)) {
        return;
      }
      const pageVariant = pageDeclaredVariant();
      // Page-arm page and any frozen test-campaign link (both arms,
      // mismatch included): do not even read the stale exp2 or hero
      // variant storage, so stale props never ride test events.
      const suppressStale = Boolean(pageVariant) || isTestCampaignLink();
      const variant = suppressStale ? null : exp2Variant(consenting);
      const activeHeroVariant = suppressStale
        ? null
        : heroVariant(consenting);
      const testIdentity = consenting ? testLinkIdentity() : null;
      const cleanProps = sanitiseProps(props);
      if (!consenting) {
        // Non-consenting events carry no variant, experiment, or UTM
        // identity at all, page-declared included.
        delete cleanProps.exp2_variant;
        delete cleanProps.hero_variant;
        delete cleanProps.variant;
        delete cleanProps.experiment_arm;
        delete cleanProps.experiment_post_id;
        delete cleanProps.experiment_block_id;
        Object.keys(cleanProps).forEach((key) => {
          if (key.startsWith("utm_") || key.startsWith("$utm_")) {
            delete cleanProps[key];
          }
        });
      } else if (suppressStale) {
        delete cleanProps.exp2_variant;
        delete cleanProps.hero_variant;
      }
      const payload = {
        api_key: POSTHOG_API_KEY,
        event: eventName,
        distinct_id: distinctId(consenting),
        properties: {
          ...cleanProps,
          // UTM attribution is query-derived: granted only.
          ...(consenting ? currentUtm() : {}),
          $referrer: consenting
            ? document.referrer || undefined
            : undefined,
          $referring_domain: consenting
            ? (() => { try { return document.referrer ? new URL(document.referrer).hostname : undefined; } catch { return undefined; } })()
            : undefined,
          $session_id: sessionId(consenting),
          page_path: pagePath(),
          page_type: pageType(pagePath()),
          $current_url: consenting
            ? window.location.href
            : stripQueryAndFragment(window.location.href),
          $process_person_profile: false,
          consent_continuity: consenting,
          landing_source: "landing_site",
          ...(consenting && pageVariant ? { variant: pageVariant } : {}),
          ...(testIdentity || {}),
          ...(variant ? { exp2_variant: variant } : {}),
          ...(activeHeroVariant ? { hero_variant: activeHeroVariant } : {}),
        },
        timestamp: new Date().toISOString(),
      };

      const body = JSON.stringify(payload);
      if (
        options.beacon &&
        typeof window.navigator !== "undefined" &&
        typeof window.navigator.sendBeacon === "function"
      ) {
        try {
          const blob = new Blob([body], { type: "application/json" });
          if (window.navigator.sendBeacon(`${POSTHOG_HOST}/capture/`, blob)) {
            return;
          }
        } catch {
          // Fall through to fetch.
        }
      }

      window.fetch(`${POSTHOG_HOST}/capture/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
        mode: "cors",
      }).catch(() => {});
    } catch {
      // Analytics must never break the page.
    }
  }

  window.liaisonPostHogCapture = capture;

  capture("$pageview", {});

  // Symmetric denominator event: consenting qualifying test-link
  // arrivals only, both arms, once per page load. Fresh accepters
  // fire it from site.js applyCookieConsent after Accept, because
  // this script already ran pre-consent for them. The shared window
  // flag stops a double fire in one load; reloads refire under the
  // same stored id and the query dedupes to the earliest exposure.
  if (hasContinuityConsent() && testLinkIdentity()) {
    if (!window.__liaisonTestLandingViewedSent) {
      window.__liaisonTestLandingViewedSent = true;
      capture("test_landing_viewed", {});
    }
  }

  capture("landing_session_started", {});

  const pageLoadedAt = Date.now();
  const pageLoadedPath = pagePath();
  let pageleaveSent = false;
  const scrollStats = {
    lastScrollY: 0,
    maxScrollY: 0,
    maxScrollHeight: 0,
    lastContentY: 0,
    maxContentY: 0,
    maxContentHeight: 0,
  };

  function vitalsRating(name, value) {
    if (name === "LCP") {
      return value <= 2500 ? "good" : value <= 4000 ? "needs-improvement" : "poor";
    }
    if (name === "FCP") {
      return value <= 1800 ? "good" : value <= 3000 ? "needs-improvement" : "poor";
    }
    if (name === "INP") {
      return value <= 200 ? "good" : value <= 500 ? "needs-improvement" : "poor";
    }
    if (name === "CLS") {
      return value <= 0.1 ? "good" : value <= 0.25 ? "needs-improvement" : "poor";
    }
    return "good";
  }

  const vitals = {};
  let vitalsFlushTimer = null;
  const pageLoadId = randomId();

  function recordVital(name, value) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return;
    }
    if (name !== "CLS" && value >= VITALS_MAX_VALUE_MS) {
      return;
    }
    const rounded =
      name === "CLS" ? Math.round(value * 1000) / 1000 : Math.round(value);
    vitals[name] = {
      name,
      value: rounded,
      rating: vitalsRating(name, rounded),
      delta: rounded,
      id: `vitals-${name}-${pageLoadId}`,
      navigationType: "navigate",
    };
    scheduleVitalsFlush();
  }

  function scheduleVitalsFlush() {
    if (vitalsFlushTimer) {
      return;
    }
    vitalsFlushTimer = setTimeout(() => flushWebVitals(false), VITALS_FLUSH_MS);
  }

  function flushWebVitals(onPageHide) {
    if (vitalsFlushTimer) {
      clearTimeout(vitalsFlushTimer);
      vitalsFlushTimer = null;
    }
    const names = Object.keys(vitals);
    if (names.length === 0) {
      return;
    }
    const props = {};
    names.forEach((name) => {
      const metric = vitals[name];
      props[`$web_vitals_${name}_event`] = { ...metric };
      props[`$web_vitals_${name}_value`] = metric.value;
      delete vitals[name];
    });
    capture("$web_vitals", props, onPageHide ? { beacon: true } : {});
  }

  function initWebVitals() {
    if (typeof window.PerformanceObserver !== "function") {
      return;
    }

    try {
      const paintObserver = new window.PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => {
          if (entry.name === "first-contentful-paint") {
            recordVital("FCP", entry.startTime);
          }
        });
      });
      paintObserver.observe({ type: "paint", buffered: true });
    } catch {
      // PerformanceObserver unavailable or unsupported entry type.
    }

    try {
      const lcpObserver = new window.PerformanceObserver((list) => {
        const entries = list.getEntries();
        const last = entries[entries.length - 1];
        if (last) {
          recordVital("LCP", last.renderTime || last.loadTime || last.startTime);
        }
      });
      lcpObserver.observe({ type: "largest-contentful-paint", buffered: true });
    } catch {
      // PerformanceObserver unavailable or unsupported entry type.
    }

    try {
      let clsValue = 0;
      const clsObserver = new window.PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => {
          if (!entry.hadRecentInput) {
            clsValue += entry.value;
            recordVital("CLS", clsValue);
          }
        });
      });
      clsObserver.observe({ type: "layout-shift", buffered: true });
    } catch {
      // PerformanceObserver unavailable or unsupported entry type.
    }

    try {
      const interactions = {};
      const inpObserver = new window.PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => {
          if (
            typeof entry.interactionId !== "number" &&
            typeof entry.interactionId !== "string"
          ) {
            return;
          }
          const end =
            typeof entry.processingEnd === "number"
              ? entry.processingEnd
              : entry.startTime + entry.duration;
          const latency = end - entry.startTime;
          const prev = interactions[entry.interactionId] || 0;
          if (latency > prev) {
            interactions[entry.interactionId] = latency;
          }
        });
        const worst = Math.max(0, ...Object.values(interactions));
        if (worst > 0) {
          recordVital("INP", worst);
        }
      });
      inpObserver.observe({ type: "event", buffered: true, durationThreshold: 16 });
    } catch {
      // PerformanceObserver unavailable or unsupported entry type.
    }
  }

  initWebVitals();

  function scrollFraction(value, total) {
    return total <= 1 ? 1 : Math.min(1, Math.max(0, value / total));
  }

  // Same $prev_pageview_* fields the PostHog web SDK sends, so web analytics
  // can read scroll depth for this page from the $pageleave event.
  function prevPageviewProps() {
    updateScrollStats();
    const s = scrollStats;
    return {
      $prev_pageview_pathname: pageLoadedPath,
      $prev_pageview_duration: (Date.now() - pageLoadedAt) / 1000,
      $prev_pageview_last_scroll: s.lastScrollY,
      $prev_pageview_last_scroll_percentage: scrollFraction(s.lastScrollY, s.maxScrollHeight),
      $prev_pageview_max_scroll: s.maxScrollY,
      $prev_pageview_max_scroll_percentage: scrollFraction(s.maxScrollY, s.maxScrollHeight),
      $prev_pageview_last_content: s.lastContentY,
      $prev_pageview_last_content_percentage: scrollFraction(s.lastContentY, s.maxContentHeight),
      $prev_pageview_max_content: s.maxContentY,
      $prev_pageview_max_content_percentage: scrollFraction(s.maxContentY, s.maxContentHeight),
    };
  }

  function sendPageleave() {
    if (pageleaveSent) {
      return;
    }
    pageleaveSent = true;
    flushWebVitals(true);
    capture(
      "$pageleave",
      {
        time_on_page_seconds: Math.round((Date.now() - pageLoadedAt) / 1000),
        ...prevPageviewProps(),
      },
      { beacon: true },
    );
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      sendPageleave();
    }
  });
  window.addEventListener("pagehide", sendPageleave);

  const sentQuartiles = new Set();

  function updateScrollStats() {
    try {
      const doc = document.documentElement;
      const scrollTop = Math.max(0, Math.round(window.scrollY || doc.scrollTop || 0));
      const viewport = window.innerHeight || doc.clientHeight || 0;
      const fullHeight = Math.max(
        doc.scrollHeight || 0,
        document.body ? document.body.scrollHeight || 0 : 0,
      );
      const contentY = scrollTop + viewport;

      scrollStats.lastScrollY = scrollTop;
      scrollStats.maxScrollY = Math.max(scrollStats.maxScrollY, scrollTop);
      scrollStats.maxScrollHeight = Math.max(
        scrollStats.maxScrollHeight,
        fullHeight - viewport,
      );
      scrollStats.lastContentY = contentY;
      scrollStats.maxContentY = Math.max(scrollStats.maxContentY, contentY);
      scrollStats.maxContentHeight = Math.max(scrollStats.maxContentHeight, fullHeight);

      if (fullHeight <= viewport) {
        return 100;
      }

      return Math.min(100, (contentY / fullHeight) * 100);
    } catch {
      return 0;
    }
  }

  function checkScrollDepth() {
    const percent = updateScrollStats();

    QUARTILES.forEach((quartile) => {
      const threshold = quartile === 100 ? 99 : quartile;
      if (percent >= threshold && !sentQuartiles.has(quartile)) {
        sentQuartiles.add(quartile);
        capture("landing_scroll_depth", { scroll_quartile: quartile });
      }
    });
  }

  let scrollTicking = false;

  function onScroll() {
    if (scrollTicking) {
      return;
    }
    scrollTicking = true;

    const run = () => {
      scrollTicking = false;
      checkScrollDepth();
    };

    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(run);
    } else {
      run();
    }
  }

  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll);
  checkScrollDepth();

  function initPricingReach() {
    const pricingSection = document.querySelector("[data-pricing-section]");
    if (!pricingSection) {
      return;
    }

    const emitPricingReached = () => {
      capture("landing_pricing_reached", {
        cta_surface: "pricing-section",
      });
    };

    if (typeof window.IntersectionObserver !== "function") {
      emitPricingReached();
      return;
    }

    const observer = new window.IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) {
            return;
          }

          emitPricingReached();
          observer.disconnect();
        });
      },
      { threshold: 0.1 },
    );

    observer.observe(pricingSection);
  }

  initPricingReach();

  document.addEventListener("click", (event) => {
    if (window.__liaisonSiteJsPresent) {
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

    const surface = link.getAttribute("data-cta-surface");
    const href = link.getAttribute("href") || "";

    if (surface) {
      capture("landing_cta_clicked", {
        cta_surface: surface,
        cta_label: link.textContent || "cta",
        destination_path: href,
      });
      return;
    }

    if (pageType(pagePath()) === "scenarios_hub") {
      let destination = "";
      try {
        destination = new URL(link.href).pathname;
      } catch {
        destination = "";
      }

      if (
        destination.startsWith("/scenarios/") &&
        destination.endsWith(".html") &&
        destination !== "/scenarios/index.html" &&
        destination !== pagePath()
      ) {
        capture("landing_cta_clicked", {
          cta_surface: "scenario_index_card",
          destination_path: destination,
        });
      }
    }
  });
})();
