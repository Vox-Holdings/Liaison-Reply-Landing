(() => {
  const APP_ORIGIN = "https://app.liaisonreply.com";
  const ATTR_STORAGE_KEY = "lk_deeplink";
  const AUTH_HINT_KEY = "liaison_auth_hint";
  const COOKIE_CONSENT_KEY = "liaison_cookie_consent";
  const LANDING_DISTINCT_ID_KEY = "liaison_posthog_distinct_id";
  const LANDING_DISTINCT_ID_PARAM = "landing_distinct_id";
  const LANDING_TRANSPORT_COOKIE_NAME = "liaison_landing_identity_transport";
  // App-side attribution mirror cookie (root domain, written by the app).
  // Declining here must delete it too, or the app keeps decorating its
  // sign-up link from a mirror the visitor just revoked.
  const APP_CONDUIT_COOKIE_NAME = "liaison_deep_link_conduit";
  const APP_CONDUIT_STORAGE_KEY = "liaison.deep-link-conduit";
  const DISTINCT_ID_EPOCH_KEY = "liaison_posthog_distinct_id_epoch";
  const AUTH_HINT_EPOCH_KEY = "liaison_auth_hint_epoch";
  const CLEARED_TOMBSTONE_KEY = "liaison_attribution_cleared";
  const VARIANT_KEYS = ["liaison_exp2_variant", "liaison_hero_variant"];
  const ATTRIBUTION_KEYS = [
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "document_referrer", "ref_id", "scenario_id", "scenario_surface",
  ];
  const FUNCTIONAL_KEYS = [
    "prefill", "prefill_message", "prefill_context", "prefill_context_field",
    "prefill_intent", "prefill_tone", "context", "billing_interval",
  ];
  // Set when consent is declined in this page load. A re-grant in the
  // same load must not resurrect the cleared query attribution: only a
  // fresh visit under granted consent captures attribution again.
  let attributionClearedThisLoad = false;
  // Epoch seen at load. A granted epoch change observed later
  // means an intermediate decline was missed while this tab was
  // frozen or in BFCache: stale variant, query, and stored
  // carriers clear and tombstone instead of rebinding.
  let initialGrantedEpoch = null;
  let internalGtagCall = false;
  // One day: long enough for a middle-clicked tab opened later the same
  // day, short enough that a stale transport cannot merge a much later
  // signup. The app deletes the cookie after its capture decision.
  const LANDING_TRANSPORT_COOKIE_DAYS = 1;
  const LANDING_DISTINCT_ID_PATTERN =
    /^lr_landing_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|id-\d+-[a-z0-9]{6,20})$/i;
  const ROOT_COOKIE_DOMAIN = ".liaisonreply.com";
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
  // Allowlist payload boundary for both senders (GA and PostHog).
  // Unknown keys, consent_epoch, distinct or session identifiers,
  // click ids, variant assignments under other names, landing
  // transport ids, and prefill free text never ride. Attribution
  // keys ride only under granted consent that was not cleared this
  // load. Destination URLs strip functional carriers, click ids,
  // transport ids, and epochs always, and strip attribution query
  // unless granted; non-consenting destinations are pathname only.
  const LANDING_EVENT_ALLOWLIST = new Set([
    "action", "cta_surface", "cta_label", "billing_interval",
    "destination_path", "session_state", "context", "scenario_id",
    "scenario_surface", "prefill_intent", "prefill_tone",
    "has_custom_text", "surface", "persona_slug", "persona_name", "method",
    "tone_of_voice",
    "hero_variant", "exp2_variant",
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "document_referrer", "ref_id", "referring_domain",
  ]);
  const LANDING_ATTRIBUTION_EVENT_KEYS = new Set([
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "document_referrer", "ref_id", "scenario_id",
    "scenario_surface", "context", "prefill_intent", "prefill_tone",
    "tone_of_voice",
    "hero_variant", "exp2_variant", "billing_interval", "referring_domain",
  ]);
  const CLICK_ID_KEYS = [
    "gclid", "fbclid", "msclkid", "dclid", "gbraid", "wbraid",
    "ttclid", "twclid", "li_fat_id", "mc_cid", "mc_eid", "yclid",
    "igshid", "_ga", "_gl",
  ];

  function stripQueryAndFragment(value) {
    try {
      const url = new URL(value, window.location.origin);
      return `${url.origin}${url.pathname}`;
    } catch {
      return String(value).split(/[?#]/)[0];
    }
  }

  function decodeRepeatedly(value) {
    let decoded = String(value);
    for (let i = 0; i < 5; i += 1) {
      try {
        const next = decodeURIComponent(decoded.replace(/\+/g, " "));
        if (next === decoded) break;
        decoded = next;
      } catch {
        break;
      }
    }
    return decoded;
  }

  const ATTRIBUTION_TOKEN_KEYS =
    "utm[-_ ](?:source|medium|campaign|term|content)|document[-_ ]referrer|referring[-_ ]domain|ref[-_ ]id|scenario[-_ ](?:id|surface|context)|consent[-_ ]epoch|landing[-_ ]distinct[-_ ]id|distinct[-_ ]id|session[-_ ]id|user[-_ ]id|click[-_ ]id|billing[-_ ]interval|prefill[-_ ](?:message|context[-_ ]field|context|intent|tone)|tone[-_ ]of[-_ ]voice|relationship[-_ ]context|prefill|ref|gclid|fbclid|msclkid|dclid|gbraid|wbraid|ttclid|twclid|email|access[-_ ]token|refresh[-_ ]token|token[-_ ]hash|token|context";
  const RENAMED_TOKEN_KEYS = "campaign|medium|source|term|content|referrer|scenario|tone|intent";
  const CAMEL_TOKEN_KEYS =
    "utmSource|utmMedium|utmCampaign|utmTerm|utmContent|documentReferrer|referringDomain|refId|scenarioId|scenarioSurface|scenarioContext|consentEpoch|landingDistinctId|distinctId|sessionId|userId|clickId|billingInterval|prefillMessage|prefillContextField|prefillContext|prefillIntent|prefillTone|toneOfVoice|relationshipContext|accessToken|refreshToken|tokenHash|campaignName|trafficSource|referralId|referrerUrl|scenarioName|sourceName|mediumName|UtmSource|UtmMedium|UtmCampaign|UtmTerm|UtmContent|DocumentReferrer|RefId|ScenarioId|ConsentEpoch|DistinctId|SessionId|UserId|ClickId";
  function scrubFreeTextAttribution(value) {
    return decodeRepeatedly(value)
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[redacted]")
      .replace(
        new RegExp(
          `["']?\\b(?:${ATTRIBUTION_TOKEN_KEYS}|${RENAMED_TOKEN_KEYS}(?:[-_ ](?:name|id|value|text|url))?|${CAMEL_TOKEN_KEYS}|[a-z0-9_]*click[a-z0-9_]*)\\b["']?\\s*(?:[:=]|=>)\\s*(?:"[^"]*"|'[^']*'|` + '`[^`]*`' + `)`,
          "gi",
        ),
        "[redacted]",
      )
      .replace(
        new RegExp(
          `["']?\\b(?:${ATTRIBUTION_TOKEN_KEYS}|${RENAMED_TOKEN_KEYS}(?:[-_ ](?:name|id|value|text|url))?|${CAMEL_TOKEN_KEYS}|[a-z0-9_]*click[a-z0-9_]*)\\b["']?\\s*(?:[:=]|=>)\\s*[^&;\n]+`,
          "gi",
        ),
        "[redacted]",
      )
      .replace(
        new RegExp(
          `\\b(?:${ATTRIBUTION_TOKEN_KEYS}|${RENAMED_TOKEN_KEYS}|${CAMEL_TOKEN_KEYS}|[a-z0-9_]*click[a-z0-9_]*)\\b\\s+(?:"[^"]*"|'[^']*'|[^&;\n,]+)`,
          "gi",
        ),
        "[redacted]",
      )
      .replace(/\butm_[a-z]+\b/gi, "[redacted]")
      .replace(/\blr_landing_[A-Za-z0-9-]+\b/g, "[redacted]")
      .replace(
        /\/(token|access[-_]?token|refresh[-_]?token|reset|verify|confirm|invite|session)\/[^/\s?#]+/gi,
        "/$1/[redacted]",
      )
      .replace(/\/[A-Za-z0-9_-]{32,}(?=\/|\s|$|[?#])/g, "/[redacted]")
      .replace(/([?&][^=\s&]+=[^\s&]*)/g, "")
      .replace(/#[^\s&;]*=[^\s&;]*/g, "");
  }
  function scrubPathSegments(pathname) {
    const segments = String(pathname).split("/");
    return segments
      .map((segment, index) => {
        if (!segment) return segment;
        let decodedSegment = segment;
        try {
          decodedSegment = decodeURIComponent(segment);
        } catch {
          // Keep raw segment for checks.
        }
        const previous = (segments[index - 1] || "").toLowerCase();
        if (
          /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(decodedSegment) ||
          /^[A-Za-z0-9_-]{32,}$/.test(decodedSegment) ||
          ["token", "access_token", "refresh_token", "accesstoken", "refreshtoken", "reset",
            "verify", "confirm", "invite", "session"].includes(previous)
        ) {
          return "[redacted]";
        }
        return segment;
      })
      .join("/");
  }
  function canonicalSenderValue(value) {
    return decodeRepeatedly(String(value)).trim().replace(/\s+/g, " ");
  }

  const DESTINATION_QUERY_ALLOWLIST = new Set([
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "scenario_id", "scenario_surface",
  ]);
  function sanitizeDestinationValue(value, consenting) {
    try {
      const url = new URL(decodeRepeatedly(value), window.location.origin);
      if (!consenting) return scrubPathSegments(url.pathname);
      const destEpoch = url.searchParams.get("consent_epoch");
      const snapshot = consentSnapshot();
      const epochOk = Boolean(destEpoch) && destEpoch === snapshot.epoch;
      const keep = [];
      if (epochOk) {
        url.searchParams.forEach((paramValue, paramKey) => {
          // Allowlist only: unknown params, email, ref, token,
          // custom click ids, functional carriers, ref_id, and
          // epochs strip from analytics destinations.
          if (
            DESTINATION_QUERY_ALLOWLIST.has(paramKey) &&
            !isTombstonedField(paramKey, paramValue)
          ) {
            keep.push([paramKey, canonicalSenderValue(paramValue)]);
          }
        });
      }
      const query = keep.length > 0
        ? `?${new URLSearchParams(keep).toString()}`
        : "";
      return `${url.origin}${scrubPathSegments(url.pathname)}${query}`;
    } catch {
      return scrubPathSegments(scrubFreeTextAttribution(String(value).split(/[?#]/)[0]));
    }
  }

  function sanitizeLandingEventPayload(payload, consenting) {
    try {
      return sanitizeLandingEventPayloadInner(payload, consenting);
    } catch {
      // Never throw from a sender, round 12.
      return {};
    }
  }
  function sanitizeLandingEventPayloadInner(payload, consenting) {
    const clean = {};
    const snapshot = consentSnapshot();
    const carrierEpoch = payload && typeof payload.consent_epoch === "string"
      ? payload.consent_epoch
      : payload && typeof payload.consentEpoch === "string"
        ? payload.consentEpoch
        : null;
    const epochMismatch = Boolean(
      carrierEpoch && (!consenting || carrierEpoch !== snapshot.epoch),
    );
    Object.entries(payload || {}).forEach(([key, value]) => {
      if (!LANDING_EVENT_ALLOWLIST.has(key)) return;
      if (snapshot.state === "declined" &&
          (key === "persona_slug" || key === "persona_name")) {
        return;
      }
      // Renamed bare values: every allowlisted string is checked
      // against the tombstone under every field name, so a cleared
      // campaign value renamed into action, cta_label, surface, or
      // any other allowlisted key strips in both senders.
      if (!isMethodEnumValue(key, value) &&
          (typeof value === "string" && value ||
          typeof value === "number") && isTombstonedAnyField(value)) return;
      if (LANDING_ATTRIBUTION_EVENT_KEYS.has(key)) {
        if (!consenting || epochMismatch) return;
        // Direct props tombstone check, both senders: stale props
        // captured before a decline, including cross-tab decline
        // plus re-grant, strip field by field.
        if (typeof value === "string" && value && isTombstonedField(key, value)) return;
        if (key === "hero_variant" || key === "exp2_variant") {
          const variantKey = key === "hero_variant"
            ? "liaison_hero_variant"
            : "liaison_exp2_variant";
          const windowVariant = key === "hero_variant"
            ? window.__heroVariant
            : window.__exp2Variant;
          // Window variant epoch: a window or direct variant rides
          // only when bound to the current epoch and agreeing with
          // any stored copy.
          // Stale window variants never rebind: a direct variant
          // rides only with a stored copy bound to the current
          // epoch and agreeing with the window copy.
          if (safeGet(`${variantKey}_epoch`) !== snapshot.epoch) return;
          const storedVariant = safeGet(variantKey);
          if (storedVariant !== value) return;
          if (windowVariant && windowVariant !== value) return;
        }
      }
      if (typeof value === "string") {
        if (key === "document_referrer" || key === "referring_domain") {
          const origin = referrerOriginOnly(value);
          if (origin) {
            clean[key] = key === "referring_domain"
              ? new URL(origin).hostname
              : origin;
          }
          return;
        }
        const decoded = decodeRepeatedly(value);
        const urlLike =
          /^(?:https?:\/\/|\/)/.test(decoded.trim()) || decoded.includes("://");
        if (key === "destination_path" || urlLike) {
          clean[key] = sanitizeDestinationValue(
            decoded,
            consenting && !epochMismatch,
          );
        } else if (LANDING_ATTRIBUTION_EVENT_KEYS.has(key)) {
          clean[key] = canonicalSenderValue(value);
        } else {
          // Every allowlisted string scrubs, not only known free
          // text keys.
          clean[key] = scrubFreeTextAttribution(value);
        }
      } else if (typeof value === "number" || typeof value === "boolean") {
        clean[key] = value;
      }
      // Non-primitive values never ride either sender.
    });
    return clean;
  }

  function gaPayloadForConsent(payload, consenting) {
    return sanitizeLandingEventPayload(payload, consenting);
  }

  function trackLandingEvent(eventName, payload = {}) {
    try {
      return trackLandingEventInner(eventName, payload);
    } catch {
      // Never throw into page code, round 12.
      return undefined;
    }
  }
  function trackLandingEventInner(eventName, payload = {}) {
    // Event-name tombstone gate: a cleared value renamed into the
    // event name itself, glued or punctuated, drops the event.
    if (typeof eventName !== "string" || !eventName ||
        isTombstonedAnyField(eventName)) return;
    checkEpochChange();
    const snapshot = consentSnapshot();
    const consenting =
      snapshot.state === "granted" && Boolean(snapshot.epoch) &&
      !attributionClearedThisLoad;
    if (!consenting) {
      // Declined or absent consent attaches no variant, stored or
      // passed in, to either sender.
      payload = { ...payload };
      delete payload.hero_variant;
      delete payload.exp2_variant;
    } else {
      payload = { ...payload };
      [["hero_variant", "__heroVariant", "liaison_hero_variant"],
       ["exp2_variant", "__exp2Variant", "liaison_exp2_variant"]].forEach(
        ([key, windowKey, storageKey]) => {
          const windowValue = window[windowKey];
          if (windowValue !== "A" && windowValue !== "B") return;
          // Stale window variant guard: remember the first granted
          // epoch this load saw the variant under. A cross-tab
          // decline plus re-grant changes the epoch, and the stale
          // window copy never rebinds to the new epoch.
          const seenKey = `__liaisonVariantEpochSeen_${storageKey}`;
          const staleKey = `__liaisonVariantStale_${storageKey}`;
          if (attributionClearedThisLoad) window[staleKey] = true;
          if (!window[seenKey]) window[seenKey] = snapshot.epoch;
          if (window[seenKey] !== snapshot.epoch) window[staleKey] = true;
          if (window[staleKey]) {
            delete payload[key];
            return;
          }
          const storedEpoch = safeGet(`${storageKey}_epoch`);
          if (
            (!storedEpoch || storedEpoch === snapshot.epoch) &&
            (!safeGet(storageKey) || safeGet(storageKey) === windowValue)
          ) {
            safeSet(storageKey, windowValue);
            safeSet(`${storageKey}_epoch`, snapshot.epoch);
            if (payload[key] === undefined) payload[key] = windowValue;
          }
        },
      );
    }

    const sanitized = sanitizeLandingEventPayload(payload, consenting);
    if (typeof window.liaisonPostHogCapture === "function") {
      window.liaisonPostHogCapture(eventName, sanitized);
    }

    if (typeof window.gtag !== "function") {
      return;
    }

    internalGtagCall = true;
    try {
      window.gtag("event", eventName, {
        ...sanitized,
        transport_type: "beacon",
      });
    } finally {
      internalGtagCall = false;
    }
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
  // Epoch order for duplicate decline resolution, round 12:
  // newest decline wins deterministically in any cookie
  // order, parity with the app parser.
  function consentEpochOrderKey(epoch, updatedAt) {
    const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
    if (epoch) {
      const web = String(epoch).match(/^(\d{10,16})-/);
      if (web) return [Number(web[1]), 2, String(epoch)];
      const native = String(epoch).match(/^native-v2-(\d+)-/);
      if (native) {
        return [
          Number.isFinite(updatedMs) ? updatedMs : Number(native[1]),
          1,
          String(epoch),
        ];
      }
      const iso = Date.parse(epoch);
      if (Number.isFinite(iso)) return [iso, 2, String(epoch)];
    }
    return [Number.isFinite(updatedMs) ? updatedMs : 0, 0, epoch || ""];
  }
  function isNewerConsentEpoch(candidate, current) {
    if (!current) return true;
    if (candidate[0] !== current[0]) return candidate[0] > current[0];
    if (candidate[1] !== current[1]) return candidate[1] > current[1];
    return candidate[2] > current[2];
  }
  function readConsent() {
    const values = readCookieValues(COOKIE_CONSENT_KEY);
    let granted = null;
    let grantedEpoch = null;
    let sawAbsent = false;
    let newestDecline = null;
    let newestDeclineKey = null;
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
        // Any explicit decline among duplicates wins, and the
        // newest decline epoch wins among declines, round 12,
        // in any cookie order.
        const declineEpoch =
          typeof parsed.consentEpoch === "string" && parsed.consentEpoch
            ? parsed.consentEpoch
            : typeof parsed.updatedAt === "string" && parsed.updatedAt
              ? parsed.updatedAt
              : null;
        const declineKey = consentEpochOrderKey(
          declineEpoch,
          typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
        );
        if (isNewerConsentEpoch(declineKey, newestDeclineKey)) {
          newestDeclineKey = declineKey;
          newestDecline = parsed;
        }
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
    if (newestDecline) return newestDecline;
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
      return readCookieValues(COOKIE_CONSENT_KEY).includes(serialized);
    }
    if (isProductionHost()) {
      // Never fall back to host-only on production hosts: a host-only
      // consent cookie on apex or www would diverge from the root
      // domain decision the app reads. The banner may reappear instead.
      return false;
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
    return readCookieValues(COOKIE_CONSENT_KEY).includes(serialized);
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
    // Cleared this load gate: decline plus re-grant in the same
    // load stays denied until the next load.
    if (attributionClearedThisLoad) continuityEnabled = false;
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

    if (continuityEnabled && typeof window.__liaisonLoadGtm === "function") {
      // GTM loads only under granted consent; the loader
      // re-reads the consent cookie and refuses after a
      // same-load decline.
      try {
        window.__liaisonLoadGtm();
      } catch {
        // Analytics must never break the page.
      }
    }
    const nextAnalyticsState = continuityEnabled ? "granted" : "denied";
    if (window.__liaisonGoogleConsentState === nextAnalyticsState) {
      return;
    }

    window.__liaisonGoogleConsentState = nextAnalyticsState;
    window.gtag("consent", "update", toGoogleConsentState(continuityEnabled));
  }

  function syncClarityConsent(continuityEnabled) {
    // Cleared this load gate: Clarity stays off and unloaded
    // after decline plus re-grant until the next load.
    const enabled = continuityEnabled === true && !attributionClearedThisLoad;

    if (typeof window.syncLiaisonClarity === "function") {
      window.syncLiaisonClarity(enabled);
      return;
    }

    if (!enabled) {
      if (typeof window.clarity === "function") {
        try {
          // Loaded-then-declined, round 12: consentv2 denied
          // plus the legacy erase call, and Clarity cookies
          // deleted here too. Residual: a Clarity script
          // already loaded in this page view cannot unload;
          // it restarts in no-consent mode until the next
          // load, when declined consent never loads it.
          window.clarity("consentv2", {
            ad_Storage: "denied",
            analytics_Storage: "denied",
          });
          window.clarity("consent", false);
        } catch {
          // Ignore Clarity revoke failures.
        }
      }
      ["_clck", "_clsk"].forEach((name) => deleteCookie(name));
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

  function consentEpochOf(consent) {
    if (!consent) return null;
    return typeof consent.consentEpoch === "string" && consent.consentEpoch
      ? consent.consentEpoch
      : typeof consent.updatedAt === "string" && consent.updatedAt
        ? consent.updatedAt
        : null;
  }

  function consentSnapshot() {
    const consent = readConsent();
    if (!consent) return { state: "absent", epoch: null, consent: null };
    return {
      state: consent.continuity === true ? "granted" : "declined",
      epoch: consentEpochOf(consent),
      consent,
    };
  }

  function checkEpochChange() {
    if (!initialGrantedEpoch || attributionClearedThisLoad) return false;
    const snapshot = consentSnapshot();
    if (snapshot.epoch === initialGrantedEpoch) return false;
    // Granted-to-granted epoch change, or granted-to-absent, with
    // no decline observed in this load: clear whole, tombstone
    // query and stored carriers, and suppress this load. A
    // no-epoch query replay then strips against the tombstone.
    clearContinuityStorage();
    return true;
  }

  function referrerOriginOnly(value) {
    try {
      const trimmed = String(value).trim();
      // Bare hostname and trailing-dot forms normalize to the
      // bare https origin, round 12, parity with the app.
      const url = new URL(
        /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
          ? trimmed
          : `https://${trimmed}`,
      );
      if (!url.hostname.includes(".")) return null;
      const host = url.hostname.replace(/\.$/, "");
      const origin = `${url.protocol}//${host}${
        url.port ? `:${url.port}` : ""}`;
      return origin && origin !== "null" ? origin : null;
    } catch {
      return null;
    }
  }

  // Cleared tombstone, round 5, identical construction to the app.
  // Canonical field hashes merge into one bounded set with no
  // eviction: junk clears cannot evict a real clear, identical
  // values dedupe deterministically, and a divergent write larger
  // than the bound keeps hashes that fit without evicting stored
  // hashes. Tradeoff: unsalted canonical hashes make low entropy
  // values dictionary reversible by anyone who can read the
  // tombstone, and a fresh identical value inside 30 days fails
  // closed. Legacy salted entries and whole-payload fingerprints
  // are still honored. One field set everywhere: attribution
  // utm_source, utm_medium, utm_campaign, utm_term, utm_content,
  // document_referrer (origin only), ref_id, scenario_id,
  // scenario_surface; functional context, prefill_message (legacy
  // prefill alias), prefill_context, prefill_context_field,
  // prefill_intent, prefill_tone, billing_interval.
  const hashCanonicalMemo = new Map();
  function hashCanonical(canonicalInput, salt, rounds = 64) {
    // Bounded hash input, round 12, parity with the app.
    const canonical = canonicalInput.length > 4096
      ? `${canonicalInput.slice(0, 4096)}:len:${canonicalInput.length}`
      : canonicalInput;
    // Bounded memo, round 13 perf, parity with the app.
    const memoKey = canonical.length <= 512
      ? `${salt}\u0001${rounds}\u0001${canonical}` : null;
    if (memoKey && hashCanonicalMemo.has(memoKey)) {
      return hashCanonicalMemo.get(memoKey);
    }
    let input = `${salt}:${canonical}`;
    let out = "";
    for (let round = 0; round < rounds; round += 1) {
      let h1 = 0xdeadbeef;
      let h2 = 0x41c6ce57;
      for (let i = 0; i < input.length; i += 1) {
        const ch = input.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
      }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      out = `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)}`;
      input = `${salt}:${out}:${canonical}`;
    }
    if (memoKey) {
      if (hashCanonicalMemo.size >= 2048) {
        hashCanonicalMemo.delete(hashCanonicalMemo.keys().next().value);
      }
      hashCanonicalMemo.set(memoKey, out);
    }
    return out;
  }

  function fingerprintOf(source, keys) {
    if (!keys.some((key) => source && source[key])) return null;
    const canonical = keys
      .map((key) => `${key}=${source && source[key] ? String(source[key]) : ""}`)
      .join("&");
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < canonical.length; i += 1) {
      const ch = canonical.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16)}`;
  }

  function attributionFingerprint(source) {
    return fingerprintOf(source, [
      "utm_source", "utm_medium", "utm_campaign", "document_referrer",
      "ref_id", "scenario_id", "scenario_surface",
    ]);
  }

  function functionalFingerprint(source) {
    return fingerprintOf(source, [
      "context", "prefill_message", "prefill_context",
      "prefill_context_field", "prefill_intent", "prefill_tone",
      "billing_interval",
    ]);
  }

  function normalizeCarrier(source) {
    const next = { ...(source || {}) };
    if (next.prefill && !next.prefill_message) next.prefill_message = next.prefill;
    if (next.prefill_message && !next.prefill) next.prefill = next.prefill_message;
    if (next.document_referrer) {
      const origin = referrerOriginOnly(next.document_referrer);
      if (origin) next.document_referrer = origin;
      else delete next.document_referrer;
    }
    return next;
  }

  const FIELD_HASH_MAX = 1024;
  const FIELD_HASH_PER_KEY_MAX = 64;
  const TOMBSTONE_TTL_MS = 30 * 86400000;
  // Cookie budget, round 13: browsers cap a cookie by name
  // plus encoded value, and encodeURIComponent expands JSON
  // punctuation threefold, so a raw-length budget silently
  // exceeded the cap and the cross-origin cookie copy dropped
  // whole. Budget on encoded length with margin under 4096.
  const COOKIE_ENCODED_BUDGET = 3800;
  function cookieEncodedLength(name, value) {
    return name.length + 1 + encodeURIComponent(value).length;
  }
  // Case-fold canonical, round 11: GOOGLE, Google, and google
  // are one tombstone value. Reads honor the legacy exact hash.
  function canonicalFieldHash(key, value) {
    return hashCanonical(`${key}=${String(value).toLowerCase()}`, "canonical-v3");
  }
  function legacyExactFieldHash(key, value) {
    return hashCanonical(`${key}=${value}`, "canonical-v3");
  }
  // Field-agnostic any-hash, round 13 perf, parity with the
  // app: one fast 8-round hash per cleared value with no
  // field name in the input, so a sender checks each
  // candidate once instead of once per field at 64 rounds.
  // anyComplete is true only when the any set covers every
  // field hash and salted entry in the record; legacy records
  // keep the per-field loop, so nothing resurrects.
  function anyFieldHash(value) {
    return hashCanonical(
      `__any__=${String(value).toLowerCase()}`,
      "canonical-any-v1",
      8,
    );
  }
  function mergeAnyHashes(target, source, refreshSameValue = false) {
    const next = (target || [])
      .filter((entry) => entry && isEntryFresh(entry.at))
      .slice(0, FIELD_HASH_MAX)
      .map((entry) => ({ hash: entry.hash, at: entry.at }));
    (source || []).forEach((entry) => {
      if (!entry || !isEntryFresh(entry.at)) return;
      const existing = next.find((item) => item.hash === entry.hash);
      if (existing) {
        existing.at = refreshSameValue
          ? Math.max(existing.at, entry.at)
          : Math.min(existing.at, entry.at);
        return;
      }
      if (next.length < FIELD_HASH_MAX) {
        next.push({ hash: entry.hash, at: entry.at });
      }
    });
    return next;
  }
  function parseAnyHashes(parsed) {
    if (!Array.isArray(parsed?.anyHashEntries)) return [];
    const raw = [];
    parsed.anyHashEntries.slice(0, 4096).forEach((entry) => {
      if (!entry || typeof entry.h !== "string" || !entry.h ||
          entry.h.length > 64) return;
      const stamp = clampEntryAt(entry.at, 0);
      if (!isEntryFresh(stamp)) return;
      const existing = raw.find((candidate) => candidate.hash === entry.h);
      if (existing) {
        existing.at = Math.min(existing.at, stamp);
      } else if (raw.length < FIELD_HASH_MAX) {
        raw.push({ hash: entry.h, at: stamp });
      }
    });
    return raw;
  }
  function anyHashesForCarriers(sources) {
    const hashes = [];
    const now = Date.now();
    const add = (value) => {
      const hash = anyFieldHash(value);
      if (!hashes.some((entry) => entry.hash === hash)) {
        hashes.push({ hash, at: now });
      }
    };
    sources.forEach((item) => {
      const normalized = normalizeCarrier(item);
      [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
        const value = normalized[key];
        if (typeof value !== "string" || !value) return;
        if (key === "document_referrer") {
          const origin = referrerOriginOnly(value);
          if (origin) {
            add(origin);
            try { add(new URL(origin).hostname); } catch { /* origin covers */ }
          } else {
            add(value);
          }
          return;
        }
        add(value);
      });
    });
    return hashes;
  }
  function saltedFieldHashHit(entry, key, value) {
    if (!entry.fields[key]) return false;
    if (entry.fields[key] ===
        hashCanonical(`${key}=${value}`, entry.salt)) return true;
    const folded = String(value).toLowerCase();
    return folded !== String(value) &&
      entry.fields[key] ===
        hashCanonical(`${key}=${folded}`, entry.salt);
  }
  // Method enum exempt, round 11: method=google is functional,
  // not a renamed utm_source. Other method values still strip.
  const METHOD_ENUM_VALUES = new Set([
    "google", "google_oauth", "apple", "email", "password",
    "magic_link", "oauth", "phone", "sms", "anonymous",
  ]);
  function isMethodEnumValue(key, value) {
    return key === "method" && typeof value === "string" &&
      METHOD_ENUM_VALUES.has(value.trim().toLowerCase());
  }

  function clampEntryAt(at, fallback) {
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return fallback;
    return Math.min(at, Date.now());
  }
  function isEntryFresh(at) {
    return Date.now() - at <= TOMBSTONE_TTL_MS;
  }
  function fieldHashCount(hashes) {
    return Object.values(hashes || {}).reduce((sum, list) => sum + list.length, 0);
  }
  // Fair bounded merge with per-entry TTL stamps: existing hashes
  // never evict, new hashes merge round robin across fields with
  // a per-field cap, dedupe keeps the earliest stamp when merging
  // copies so a junk shadow cookie cannot refresh or starve real
  // entries. A fresh clear refreshes only its own values.
  function mergeFieldHashes(target, source, refreshSameValue = false) {
    const next = {};
    Object.entries(target || {}).forEach(([key, list]) => {
      next[key] = (Array.isArray(list) ? list : [])
        .filter((entry) => entry && isEntryFresh(entry.at))
        .slice(0, FIELD_HASH_PER_KEY_MAX)
        .map((entry) => ({ hash: entry.hash, at: entry.at }));
    });
    let count = fieldHashCount(next);
    const queues = Object.entries(source || {}).map(([key, list]) => ({
      key,
      list: (Array.isArray(list) ? list : []).filter(
        (entry) => entry && isEntryFresh(entry.at),
      ),
      index: 0,
    }));
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const queue of queues) {
        if (queue.index >= queue.list.length) continue;
        progressed = true;
        const entry = queue.list[queue.index];
        queue.index += 1;
        if (!next[queue.key]) next[queue.key] = [];
        const existing = next[queue.key].find((item) => item.hash === entry.hash);
        if (existing) {
          existing.at = refreshSameValue
            ? Math.max(existing.at, entry.at)
            : Math.min(existing.at, entry.at);
          continue;
        }
        if (count < FIELD_HASH_MAX && next[queue.key].length < FIELD_HASH_PER_KEY_MAX) {
          next[queue.key].push({ hash: entry.hash, at: entry.at });
          count += 1;
        }
      }
    }
    Object.keys(next).forEach((key) => {
      if (next[key].length === 0) delete next[key];
    });
    return next;
  }
  function parseFieldHashMap(parsed) {
    const raw = {};
    const push = (key, hash, at, fallback) => {
      if (typeof hash !== "string" || !hash) return;
      const stamp = clampEntryAt(at, fallback);
      if (!isEntryFresh(stamp)) return;
      if (!raw[key]) raw[key] = [];
      if (raw[key].length >= 128) return;
      const existing = raw[key].find((entry) => entry.hash === hash);
      if (existing) existing.at = Math.min(existing.at, stamp);
      else raw[key].push({ hash, at: stamp });
    };
    if (Array.isArray(parsed?.fieldHashEntries)) {
      parsed.fieldHashEntries.slice(0, 4096).forEach((entry) => {
        if (entry && typeof entry.k === "string" && entry.k) {
          push(entry.k, entry.h, entry.at, 0);
        }
      });
      return mergeFieldHashes({}, raw);
    }
    const globalAt = clampEntryAt(parsed?.at, Date.now());
    if (parsed?.fieldHashes && typeof parsed.fieldHashes === "object") {
      Object.entries(parsed.fieldHashes).forEach(([key, list]) => {
        if (Array.isArray(list)) {
          list.forEach((hash) => push(key, hash, globalAt, globalAt));
        }
      });
    }
    return mergeFieldHashes({}, raw);
  }
  function serializeFieldHashes(hashes) {
    const fieldHashes = {};
    const fieldHashEntries = [];
    Object.entries(hashes || {}).forEach(([key, list]) => {
      const seen = new Set();
      fieldHashes[key] = [];
      list.forEach((entry) => {
        if (seen.has(entry.hash)) return;
        seen.add(entry.hash);
        fieldHashes[key].push(entry.hash);
        fieldHashEntries.push({ k: key, h: entry.hash, at: entry.at });
      });
    });
    return { fieldHashes, fieldHashEntries };
  }
  function truncateFieldHashes(hashes, build, maxChars, measure) {
    // Linear round-robin truncation with incremental length
    // accounting in the caller's measure (encoded cookie
    // length, round 13) and one final verification build.
    // Queues run newest first so just-cleared values fit the
    // cross-origin cookie copy; older hashes are the subset
    // residual, never the newest.
    const measureLength = measure || ((value) => value.length);
    const truncated = {};
    const accepted = [];
    let estimated = measureLength(build({}));
    const queues = Object.entries(hashes || {}).map(([key, list]) => ({
      key,
      list: [...list].sort((a, b) => b.at - a.at),
      index: 0,
    }));
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const queue of queues) {
        if (queue.index >= queue.list.length) continue;
        const entry = queue.list[queue.index];
        queue.index += 1;
        progressed = true;
        const cost =
          measureLength(JSON.stringify({ k: queue.key, h: entry.hash, at: entry.at })) +
          measureLength(JSON.stringify(entry.hash)) +
          measureLength(JSON.stringify(queue.key)) + 12;
        if (estimated + cost <= maxChars) {
          if (!truncated[queue.key]) truncated[queue.key] = [];
          truncated[queue.key].push(entry);
          accepted.push({ key: queue.key, entry });
          estimated += cost;
        }
      }
    }
    while (accepted.length > 0 && measureLength(build(truncated)) > maxChars) {
      const last = accepted.pop();
      truncated[last.key] = truncated[last.key].filter(
        (entry) => entry !== last.entry,
      );
      if (truncated[last.key].length === 0) delete truncated[last.key];
    }
    return truncated;
  }
  function truncateAnyHashes(anyHashes, build, maxChars, measure) {
    const sorted = [...(anyHashes || [])].sort((a, b) => b.at - a.at);
    const accepted = [];
    let estimated = measure(build([]));
    sorted.forEach((entry) => {
      const cost =
        measure(JSON.stringify({ h: entry.hash, at: entry.at })) + 4;
      if (estimated + cost <= maxChars) {
        accepted.push(entry);
        estimated += cost;
      }
    });
    while (accepted.length > 0 && measure(build(accepted)) > maxChars) {
      accepted.pop();
    }
    return accepted;
  }
  function fieldHashesForCarriers(sources) {
    const hashes = {};
    const now = Date.now();
    sources.forEach((item) => {
      const normalized = normalizeCarrier(item);
      [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
        const value = normalized[key];
        if (typeof value === "string" && value) {
          if (!hashes[key]) hashes[key] = [];
          const hash = canonicalFieldHash(key, value);
          if (!hashes[key].some((entry) => entry.hash === hash)) {
            hashes[key].push({ hash, at: now });
          }
        }
      });
    });
    return hashes;
  }
  function isFieldHashHit(hashes, key, value) {
    if (!value) return false;
    const canonicalValue = key === "document_referrer"
      ? referrerOriginOnly(value) || value
      : value;
    const hash = canonicalFieldHash(key, canonicalValue);
    const legacyHash = canonicalValue === canonicalValue.toLowerCase()
      ? hash
      : legacyExactFieldHash(key, canonicalValue);
    return Boolean(hashes && hashes[key] &&
      hashes[key].some((entry) =>
        (entry.hash === hash || entry.hash === legacyHash) &&
        isEntryFresh(entry.at)));
  }

  let tombstoneCacheSignature = null;
  let tombstoneCacheValue = undefined;
  function readTombstone() {
    // Same-load overlay first: a tombstone write that could not
    // be verified in storage still strips in this load, in this
    // sender and in landing-posthog.js through the shared window
    // copy.
    const raws = [
      typeof window.__liaisonTombstoneOverlay === "string"
        ? window.__liaisonTombstoneOverlay
        : null,
      safeGet(CLEARED_TOMBSTONE_KEY),
      ...readCookieValues(CLEARED_TOMBSTONE_KEY)];
    const signature = raws.join("\u0001");
    if (tombstoneCacheValue !== undefined &&
        signature === tombstoneCacheSignature) {
      return tombstoneCacheValue;
    }
    const merged = {
      entries: [], legacyFingerprints: [], legacyFingerprintAts: {},
      fieldHashes: {}, anyHashes: [], anyComplete: false, epoch: null,
    };
    const seen = new Set();
    const copies = [];
    raws.forEach((raw) => {
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.entries)) {
            parsed.entries.slice(0, 64).forEach((entry) => {
              const at = clampEntryAt(entry?.at, 0);
              if (
                entry && typeof entry.salt === "string" && entry.salt &&
                entry.fields && typeof entry.fields === "object" &&
                at > 0 && isEntryFresh(at)
              ) {
                const key = JSON.stringify(entry.fields);
                if (!seen.has(key)) {
                  seen.add(key);
                  merged.entries.push({ ...entry, at });
                }
              }
            });
          }
          const addFingerprint = (value, at, fallback) => {
            if (typeof value !== "string" || !value) return;
            if (merged.legacyFingerprints.length >= 256) return;
            const stamp = clampEntryAt(at, fallback);
            if (!isEntryFresh(stamp)) return;
            if (!merged.legacyFingerprints.includes(value)) {
              merged.legacyFingerprints.push(value);
            }
            merged.legacyFingerprintAts[value] =
              merged.legacyFingerprintAts[value]
                ? Math.min(merged.legacyFingerprintAts[value], stamp)
                : stamp;
          };
          if (Array.isArray(parsed?.fingerprintEntries)) {
            parsed.fingerprintEntries.slice(0, 1024).forEach((entry) => {
              addFingerprint(entry?.h, entry?.at, 0);
            });
          } else {
            const globalAt = clampEntryAt(parsed?.at, Date.now());
            const legacy = Array.isArray(parsed?.fingerprints)
              ? parsed.fingerprints
              : typeof parsed?.fingerprint === "string" && parsed.fingerprint
                ? [parsed.fingerprint]
                : [];
            legacy.forEach((value) => addFingerprint(value, globalAt, globalAt));
          }
          const copyFieldHashes = parseFieldHashMap(parsed);
          const copyAnyHashes = parseAnyHashes(parsed);
          copies.push({
            fieldHashes: copyFieldHashes,
            anyHashes: copyAnyHashes,
            anyComplete: parsed?.anyComplete === true,
            entries: Array.isArray(parsed?.entries)
              ? parsed.entries.length : 0,
          });
          merged.fieldHashes = mergeFieldHashes(
            merged.fieldHashes,
            copyFieldHashes,
          );
          merged.anyHashes = mergeAnyHashes(
            merged.anyHashes,
            copyAnyHashes,
          );
          // Newest tombstone epoch wins among copies, round
          // 12, in any copy order.
          if (parsed?.epoch &&
              isNewerConsentEpoch(
                consentEpochOrderKey(parsed.epoch, null),
                merged.epoch
                  ? consentEpochOrderKey(merged.epoch, null)
                  : null)) {
            merged.epoch = parsed.epoch;
          }
        } catch {
          // Junk tombstone values authorize nothing.
        }
      });
    merged.fingerprints = merged.legacyFingerprints;
    // Union completeness, round 13, parity with the app: one
    // complete copy holding every merged hash and entry keeps
    // the union complete; a divergent incomplete copy forces
    // the per-field sender loop.
    merged.anyComplete = merged.entries.length === 0 && copies.some(
      (copy) =>
        copy.anyComplete &&
        copy.anyHashes.length === merged.anyHashes.length &&
        fieldHashCount(copy.fieldHashes) ===
          fieldHashCount(merged.fieldHashes),
    );
    const result = merged.entries.length > 0 ||
      merged.legacyFingerprints.length > 0 ||
      fieldHashCount(merged.fieldHashes) > 0 ||
      merged.anyHashes.length > 0
      ? merged
      : null;
    tombstoneCacheSignature = signature;
    tombstoneCacheValue = result;
    return result;
  }

  function stripClearedFields(source) {
    const tombstone = readTombstone();
    const next = normalizeCarrier(source);
    if (!tombstone) return next;
    [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
      const value = next[key];
      if (typeof value !== "string" || !value) return;
      // Candidate capture check, round 12.
      if (isTombstonedField(key, value)) delete next[key];
    });
    if (tombstone.legacyFingerprints.includes(attributionFingerprint(source))) {
      ATTRIBUTION_KEYS.forEach((key) => delete next[key]);
    }
    if (tombstone.legacyFingerprints.includes(functionalFingerprint(normalizeCarrier(source)))) {
      FUNCTIONAL_KEYS.forEach((key) => delete next[key]);
    }
    return next;
  }

  function isClearedReplay(source) {
    const normalized = normalizeCarrier(source);
    const stripped = stripClearedFields(normalized);
    return [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].some(
      (key) => normalized[key] && !stripped[key],
    );
  }

  function isTombstonedField(key, value) {
    const tombstone = readTombstone();
    if (!tombstone || !value) return false;
    try {
      const canonical = canonicalSenderValue(value);
      // Any-hash hit, round 13: a cleared value strips under
      // any field name at capture too, one fast hash per
      // candidate before the per-field loop.
      const anySet = new Set(
        (tombstone.anyHashes || [])
          .filter((entry) => isEntryFresh(entry.at))
          .map((entry) => entry.hash),
      );
      if (anySet.size > 0 &&
          senderTombstoneCandidates(canonical).some((form) =>
            anySet.has(anyFieldHash(form)))) {
        return true;
      }
      // Capture parity, round 12: normalized candidate forms
      // check under the field itself at capture, not only in
      // senders, and legacy salted entries check
      // unconditionally beside canonical hashes.
      const hit = (field, candidate) =>
        senderTombstoneCandidates(candidate).some((form) => {
          const valueForField = field === "document_referrer"
            ? referrerOriginOnly(form) || form
            : field === "referring_domain"
              ? (() => {
                  try {
                    return new URL(
                      /^[a-z][a-z0-9+.-]*:\/\//i.test(form)
                        ? form
                        : `https://${form}`,
                    ).hostname.replace(/\.$/, "");
                  } catch {
                    return form.replace(/\.$/, "");
                  }
                })()
              : form;
          return isFieldHashHit(
            tombstone.fieldHashes, field, valueForField) ||
            (tombstone.entries || []).some((entry) =>
              Boolean(entry.fields[field]) &&
              (saltedFieldHashHit(entry, field, form) ||
               saltedFieldHashHit(entry, field, valueForField))) ||
            (field === "referring_domain" &&
              (tombstone.entries || []).some((entry) =>
                Boolean(entry.fields.document_referrer) &&
                (saltedFieldHashHit(
                  entry, "document_referrer",
                  `https://${valueForField}`) ||
                 saltedFieldHashHit(
                   entry, "document_referrer", valueForField))));
        });
      if (key === "scenario_context") {
        const parts = canonical.split("|")
          .map((part) => part.trim()).filter(Boolean);
        return hit("scenario_context", canonical) ||
          [canonical, ...parts].some((candidate) =>
          ["prefill_context", "prefill_intent",
            "prefill_tone", "prefill_message", "context"].some(
            (field) => hit(field, candidate),
          ));
      }
      if (key === "referring_domain" || key === "document_referrer") {
        return hit("referring_domain", canonical) ||
          hit("document_referrer", canonical);
      }
      if (key === "context") {
        return hit("context", canonical) ||
          hit("prefill_context", canonical);
      }
      if (key === "tone_of_voice") {
        return hit("tone_of_voice", canonical) ||
          hit("prefill_tone", canonical);
      }
      return hit(key, canonical);
    } catch {
      // Never throw from capture, round 12: fail closed.
      return true;
    }
  }

  const TOMBSTONE_ANY_FIELDS = [
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "document_referrer", "referring_domain", "ref_id",
    "scenario_id", "scenario_surface", "scenario_context", "context",
    "prefill_message", "prefill_context", "prefill_context_field",
    "prefill_intent", "prefill_tone", "billing_interval",
    "tone_of_voice", "session_id", "distinct_id",
    "landing_distinct_id", "user_id", "consent_epoch",
  ];
  // Sender tombstone candidates, round 10: bare, renamed, glued,
  // punctuated, camel-joined, separator-joined, numeric, and
  // bounded-substring forms of a cleared value all check against
  // the tombstone under every field name that actually holds
  // hashes. Substring enumeration is bounded to short tokens and
  // fields present in the tombstone, and results memoize per
  // tombstone object, so a load with no tombstone pays nothing.
  // Normalized tombstone forms, round 12: HTML entities,
  // fullwidth and compatibility characters, and zero-width
  // joiners normalize before candidate expansion, in capture
  // and in every sender copy. Bounded: three entity passes,
  // expansion input capped, candidate count capped.
  function normalizeSenderText(value) {
    let text = String(value);
    const named = {
      amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
      nbsp: " ", sol: "/", colon: ":", semi: ";", equals: "=",
      quest: "?", commat: "@", hyphen: "-", lowbar: "_",
      period: ".", plus: "+", percnt: "%", num: "#",
    };
    for (let pass = 0; pass < 3; pass += 1) {
      const next = text
        // Semicolon-less entity forms, round 13: HTML parsers
        // accept &#x67 and &#103 with no semicolon, and legacy
        // named references such as &amp with no semicolon, so a
        // replay spelled that way normalizes to the cleared
        // value and strips on exact hash match only.
        .replace(/&#[xX]([0-9a-fA-F]{1,6});?/g, (match, hex) => {
          const code = parseInt(hex, 16);
          return code >= 32 && code <= 0x10ffff
            ? String.fromCodePoint(code) : match;
        })
        .replace(/&#(\d{1,7});?/g, (match, dec) => {
          const code = parseInt(dec, 10);
          return code >= 32 && code <= 0x10ffff
            ? String.fromCodePoint(code) : match;
        })
        .replace(/&([a-zA-Z]+);?/g, (match, name) => {
          if (Object.prototype.hasOwnProperty.call(named, name)) {
            return named[name];
          }
          if (match.endsWith(";")) return match;
          const prefixes = Object.keys(named)
            .filter((known) => name.startsWith(known))
            .sort((a, b) => b.length - a.length);
          return prefixes.length
            ? named[prefixes[0]] + name.slice(prefixes[0].length)
            : match;
        });
      if (next === text) break;
      text = next;
    }
    try {
      text = text.normalize("NFKC");
    } catch {
      // Older engines keep the un-normalized form; the raw
      // candidate still checks.
    }
    return text.replace(/[\u200B-\u200D\uFEFF\u2060\u00AD]/g, "");
  }
  // Bounded base64 decode, round 12: a replayed cleared value
  // encoded as base64 or base64url decodes one or two levels
  // and checks as a candidate. Only printable decodes of a
  // bounded token count, and a decode strips only on an exact
  // tombstone hash match, so random tokens do not overblock.
  function boundedBase64Decode(token) {
    if (!token || token.length < 4 || token.length > 512) return null;
    if (!/^[A-Za-z0-9+/=_-]+$/.test(token)) return null;
    if (!/[A-Za-z]/.test(token)) return null;
    const clean = token.replace(/-/g, "+").replace(/_/g, "/")
      .replace(/=+$/, "");
    if (clean.length % 4 === 1) return null;
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bits = 0;
    let bitCount = 0;
    const bytes = [];
    for (const ch of clean) {
      const value = alphabet.indexOf(ch);
      if (value < 0) return null;
      bits = (bits << 6) | value;
      bitCount += 6;
      if (bitCount >= 8) {
        bitCount -= 8;
        bytes.push((bits >> bitCount) & 0xff);
      }
    }
    if (bytes.length < 3) return null;
    let decoded = "";
    for (const byte of bytes) {
      if (byte < 32 || byte > 126) return null;
      decoded += String.fromCharCode(byte);
    }
    return decoded === token ? null : decoded;
  }
  // Referrer forms, round 12: bare hostname, trailing-dot
  // hostname, origin, scheme variants, www variants, and
  // host plus path all enumerate, so a cleared origin strips
  // however the replay spells the referrer.
  function referrerCandidateForms(token, add) {
    const hostLike =
      /^[a-z0-9-]+(\.[a-z0-9-]+)+\.?(:\d+)?([/?#].*)?$/i.test(token);
    const urlLike = /^[a-z][a-z0-9+.-]*:\/\//i.test(token);
    if (!hostLike && !urlLike) return;
    try {
      const url = new URL(urlLike ? token : `https://${token}`);
      const host = url.hostname.replace(/\.$/, "");
      if (!host || !host.includes(".")) return;
      const bareHost = host.replace(/^www\./, "");
      [host, bareHost, `www.${bareHost}`].forEach((form) => {
        add(form);
        add(`${form}.`);
        add(`https://${form}`);
        add(`http://${form}`);
        if (url.pathname && url.pathname !== "/") {
          add(`${form}${url.pathname}`);
          add(`https://${form}${url.pathname}`);
        }
      });
      add(url.origin);
      add(url.origin.replace(/\.$/, ""));
    } catch {
      // Not a referrer shape; bare candidates still check.
    }
  }
  const senderCandidateCache = new Map();
  function senderTombstoneCandidates(value) {
    const rawCanonical = canonicalSenderValue(value);
    if (!rawCanonical) return [];
    // Perf, round 12: expansion input is bounded. A longer
    // value still exact-checks through its bounded prefix
    // candidates and the field check, but expansion work and
    // hash work never scale with an unbounded sender prop.
    const canonical = normalizeSenderText(rawCanonical).slice(0, 2048);
    const cached = senderCandidateCache.get(canonical);
    if (cached) return [...cached];
    const out = new Set([canonical, canonical.toLowerCase()]);
    const add = (candidate) => {
      if (!candidate || out.size >= 384) return;
      const form = normalizeSenderText(candidate);
      if (!form || form.length > 512) return;
      out.add(form);
      out.add(form.toLowerCase());
    };
    const expandToken = (token, depth) => {
      if (!token || out.size >= 384) return;
      const normalized = normalizeSenderText(token);
      add(normalized);
      const trimmed = normalized
        .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
      add(trimmed);
      // Separator, camel, and space joins, round 12: the
      // parts of a joined replay re-join every way a cleared
      // value could have been stored.
      const parts = trimmed
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(/[-_./\s]+/)
        .filter(Boolean);
      parts.forEach((part) => { if (part.length >= 3) add(part); });
      if (parts.length > 1 && parts.length <= 8) {
        ["-", "_", ".", "/", " ", ""].forEach((joiner) =>
          add(parts.join(joiner)));
        add(parts.map((part, index) => index === 0
          ? part.toLowerCase()
          : part.charAt(0).toUpperCase() +
            part.slice(1).toLowerCase()).join(""));
        add(parts.map((part) =>
          part.charAt(0).toUpperCase() +
          part.slice(1).toLowerCase()).join(""));
      }
      add(trimmed.replace(/^\d+/, "").replace(/\d+$/, ""));
      add(trimmed.replace(/^0+(?=\d)/, ""));
      if (/^\d+\.0+$/.test(trimmed)) add(trimmed.split(".")[0]);
      referrerCandidateForms(trimmed, add);
      referrerCandidateForms(normalized, add);
      if (depth < 2) {
        const decoded = boundedBase64Decode(trimmed);
        if (decoded) {
          add(decoded);
          expandToken(decoded, depth + 1);
        }
      }
      // Short glued forms enumerate; slice tune against
      // overblocking: longer tokens need a longer slice and
      // total glued affix is bounded, so freedom rides when
      // free is tombstoned while freex strips.
      if (trimmed.length >= 4 && trimmed.length <= 40) {
        for (let i = 0; i <= 3; i += 1) {
          for (let j = trimmed.length - 3; j <= trimmed.length; j += 1) {
            if (j - i < 3) continue;
            if (j - i < 5 && i + (trimmed.length - j) > 2) continue;
            if (i + (trimmed.length - j) > 4) continue;
            if (i === 0 && j === trimmed.length) continue;
            add(trimmed.slice(i, j));
          }
        }
      }
    };
    expandToken(canonical, 0);
    canonical
      .split(/[|\s,;:!?()[\]{}<>"'`~@#$%^&*+=\\]+/)
      .slice(0, 128)
      .forEach((token) => expandToken(token, 0));
    try {
      const url = new URL(canonical, window.location.origin);
      url.searchParams.forEach((paramValue) =>
        expandToken(paramValue, 0));
      url.pathname.split("/").forEach((segment) => {
        if (segment) expandToken(segment, 0);
      });
    } catch {
      // Not a URL; bare candidates above still check.
    }
    const result = [...out].slice(0, 384);
    if (senderCandidateCache.size >= 256) {
      // Evict oldest, never clear the whole cache under load.
      senderCandidateCache.delete(
        senderCandidateCache.keys().next().value);
    }
    if (canonical.length <= 512) {
      senderCandidateCache.set(canonical, result);
    }
    return [...result];
  }
  let tombstoneAnyCache = new Map();
  let tombstoneAnyCacheOwner = null;
  function isTombstonedAnyField(value) {
    try {
      return isTombstonedAnyFieldInner(value);
    } catch {
      // Never throw from a sender, round 12: drop the value.
      return true;
    }
  }
  // Precomputed sender index, round 13 perf: fields, the
  // field-agnostic any-hash set, per-field hash sets, and
  // salted entries grouped by field build once per tombstone
  // identity, not once per sender prop.
  let senderIndexCacheOwner = null;
  let senderIndexCacheValue = null;
  function senderCheckIndex(tombstone) {
    if (senderIndexCacheValue && senderIndexCacheOwner === tombstone) {
      return senderIndexCacheValue;
    }
    const present = new Set(Object.keys(tombstone.fieldHashes || {}));
    (tombstone.entries || []).forEach((entry) => {
      Object.keys(entry.fields || {}).forEach((field) => present.add(field));
    });
    const fields = TOMBSTONE_ANY_FIELDS.filter((field) =>
      present.has(field) ||
      (field === "context" && present.has("prefill_context")) ||
      (field === "tone_of_voice" && present.has("prefill_tone")) ||
      (field === "referring_domain" && present.has("document_referrer")) ||
      (field === "scenario_context" && present.has("prefill_context")));
    const hashSets = {};
    const saltedByField = {};
    fields.forEach((field) => {
      hashSets[field] = new Set(
        (tombstone.fieldHashes[field] || []).map((entry) => entry.hash),
      );
      saltedByField[field] = (tombstone.entries || []).filter(
        (entry) =>
          Boolean(entry.fields[field]) ||
          (field === "referring_domain" &&
            Boolean(entry.fields.document_referrer)),
      );
    });
    const index = {
      fields,
      hashSets,
      saltedByField,
      anySet: new Set(
        (tombstone.anyHashes || [])
          .filter((entry) => isEntryFresh(entry.at))
          .map((entry) => entry.hash),
      ),
      anyComplete:
        tombstone.anyComplete === true &&
        (tombstone.entries || []).length === 0,
    };
    senderIndexCacheOwner = tombstone;
    senderIndexCacheValue = index;
    return index;
  }
  function isTombstonedAnyFieldInner(value) {
    if (value === null || value === undefined || value === "") return false;
    const tombstone = readTombstone();
    if (!tombstone) return false;
    if (tombstoneAnyCacheOwner !== tombstone) {
      tombstoneAnyCacheOwner = tombstone;
      tombstoneAnyCache = new Map();
    }
    const cacheKey = `${String(value).slice(0, 2048)}:${String(value).length}`;
    if (tombstoneAnyCache.has(cacheKey)) {
      return tombstoneAnyCache.get(cacheKey);
    }
    const index = senderCheckIndex(tombstone);
    const candidates = senderTombstoneCandidates(value);
    // Field-agnostic fast path, round 13: one 8-round
    // any-hash per candidate. A hit strips regardless of
    // completeness; completeness only decides whether the
    // per-field legacy loop can skip.
    let result = index.anySet.size > 0 && candidates.some((candidate) =>
      index.anySet.has(anyFieldHash(candidate)));
    if (!result && !index.anyComplete && index.fields.length > 0) {
      result = candidates.some((candidate) =>
        index.fields.some((field) => {
          const valueForField = field === "document_referrer"
            ? referrerOriginOnly(candidate) || candidate
            : field === "referring_domain"
              ? (() => {
                  try {
                    return new URL(
                      /^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)
                        ? candidate
                        : `https://${candidate}`,
                    ).hostname.replace(/\.$/, "");
                  } catch {
                    return candidate.replace(/\.$/, "");
                  }
                })()
              : candidate;
          if (index.hashSets[field].has(
            canonicalFieldHash(field, valueForField),
          ) || (valueForField !== valueForField.toLowerCase() &&
            index.hashSets[field].has(
              legacyExactFieldHash(field, valueForField),
            ))) return true;
          return (index.saltedByField[field] || []).some((entry) => {
            const forms = [candidate, valueForField];
            if (field === "referring_domain") {
              forms.push(`https://${valueForField}`);
              forms.push(`http://${valueForField}`);
            }
            return forms.some((form) =>
              saltedFieldHashHit(entry, field, form) ||
              (field === "referring_domain" &&
                (saltedFieldHashHit(
                  entry, "document_referrer", `https://${form}`) ||
                 saltedFieldHashHit(
                   entry, "document_referrer", form))));
          });
        }));
    }
    if (tombstoneAnyCache.size >= 256) {
      tombstoneAnyCache.delete(tombstoneAnyCache.keys().next().value);
    }
    tombstoneAnyCache.set(cacheKey, result);
    return result;
  }
  function writeTombstone(source, epoch) {
    const sources = Array.isArray(source) ? source : [source];
    const existing = readTombstone();
    const fieldHashes = mergeFieldHashes(
      existing ? existing.fieldHashes : {},
      fieldHashesForCarriers(sources),
      true,
    );
    const newAnyHashes = anyHashesForCarriers(sources);
    const anyHashes = mergeAnyHashes(
      existing ? existing.anyHashes : [],
      newAnyHashes,
      true,
    );
    const entries = existing ? existing.entries : [];
    const legacyFingerprints = existing ? existing.legacyFingerprints : [];
    const legacyFingerprintAts = existing ? existing.legacyFingerprintAts : {};
    if (fieldHashCount(fieldHashes) === 0 && entries.length === 0 &&
        legacyFingerprints.length === 0) return true;
    // Complete only when the existing record was already
    // complete or empty and every new any-hash fit, round 13.
    const anyComplete =
      entries.length === 0 &&
      (!existing || existing.anyComplete ||
        (fieldHashCount(existing.fieldHashes) === 0 &&
          (existing.anyHashes || []).length === 0)) &&
      newAnyHashes.every((entry) =>
        anyHashes.some((merged) => merged.hash === entry.hash));
    // Newest epoch wins on write too, round 12: a stale
    // duplicate decline clear never overwrites a newer
    // tombstone epoch already stored.
    const writeEpoch = epoch && existing?.epoch
      ? (isNewerConsentEpoch(
          consentEpochOrderKey(epoch, null),
          consentEpochOrderKey(existing.epoch, null))
          ? epoch
          : existing.epoch)
      : epoch || existing?.epoch || null;
    const build = (
      hashes,
      entriesSubset = entries,
      anySubset = anyHashes,
      complete = anyComplete,
    ) => JSON.stringify({
      v: 4,
      entries: entriesSubset,
      fingerprints: legacyFingerprints,
      fingerprintEntries: legacyFingerprints.map((hash) => ({
        h: hash,
        at: legacyFingerprintAts[hash] || Date.now(),
      })),
      ...serializeFieldHashes(hashes),
      anyHashEntries: anySubset.map((entry) => ({
        h: entry.hash,
        at: entry.at,
      })),
      anyComplete: complete,
      epoch: writeEpoch,
      at: Date.now(),
    });
    const serialized = build(fieldHashes);
    window.__liaisonTombstoneOverlay = serialized;
    tombstoneCacheSignature = null;
    tombstoneCacheValue = undefined;
    safeSet(CLEARED_TOMBSTONE_KEY, serialized);
    // Cookie copy, round 13: encoded-length budget, newest
    // first, legacy entries and any-hashes and field hashes
    // each get a share so no collection starves the
    // cross-origin copy whole. Local copy keeps the full
    // set. Host-only shadows expire first and the exact
    // written copy must read back. anyComplete in the cookie
    // copy stays true only when every any-hash fits.
    const measure = (value) =>
      cookieEncodedLength(CLEARED_TOMBSTONE_KEY, value);
    let cookieSerialized = serialized;
    if (measure(cookieSerialized) > COOKIE_ENCODED_BUDGET) {
      let entriesSubset = [...entries]
        .sort((a, b) => (b.at || 0) - (a.at || 0));
      while (entriesSubset.length > 0 &&
          measure(build({}, entriesSubset, [], false)) >
            Math.floor(COOKIE_ENCODED_BUDGET * 0.4)) {
        entriesSubset = entriesSubset.slice(0, -1);
      }
      const anySubset = truncateAnyHashes(
        anyHashes,
        (candidate) => build({}, entriesSubset, candidate, false),
        Math.floor(COOKIE_ENCODED_BUDGET * 0.75),
        measure,
      );
      const cookieAnyComplete =
        anyComplete && anySubset.length === anyHashes.length;
      const buildCookie = (hashes) =>
        build(hashes, entriesSubset, anySubset, cookieAnyComplete);
      cookieSerialized = buildCookie(
        truncateFieldHashes(
          fieldHashes, buildCookie, COOKIE_ENCODED_BUDGET, measure),
      );
    }
    deleteHostOnlyCookie(CLEARED_TOMBSTONE_KEY);
    writeCookie(CLEARED_TOMBSTONE_KEY, cookieSerialized, 30);
    const verified = safeGet(CLEARED_TOMBSTONE_KEY) === serialized &&
      readCookieValues(CLEARED_TOMBSTONE_KEY).includes(cookieSerialized);
    if (!verified) {
      // Fail closed and report without any cleared value.
      window.__liaisonTombstoneWriteFailed = true;
      if (typeof console !== "undefined" && console.warn) {
        console.warn("[consent] tombstone write could not be verified; failing closed");
      }
    }
    return verified;
  }

  function divergentCarriers() {
    // Every divergent copy is its own tombstone entry: query,
    // landing local, each landing cookie duplicate, app conduit
    // local, and each app conduit cookie duplicate. No copy is
    // merged over another before tombstoning.
    return [
      currentQueryAttribution(),
      parseStoredAttribution(safeGet(ATTR_STORAGE_KEY)),
      ...readCookieValues(ATTR_STORAGE_KEY).map(parseStoredAttribution),
      parseStoredAttribution(safeGet(APP_CONDUIT_STORAGE_KEY)),
      ...readCookieValues(APP_CONDUIT_COOKIE_NAME).map(parseStoredAttribution),
    ];
  }

  // Pre-consent queue purge: queued gtag event, config, and
  // non-control set entries from before a consent decision never
  // replay when GTM loads on grant, and never sit queued after a
  // decline. Consent entries and control set entries (ads data
  // redaction, url passthrough) stay; the loader re-pushes
  // gtm.start itself. CamelCase and renamed attribution text in
  // any queued entry also purges it.
  function purgePreConsentQueue() {
    try {
      if (!Array.isArray(window.dataLayer)) return;
      const attributionText =
        /(?:utm_|utmSource|utmMedium|utmCampaign|utmTerm|utmContent|scenario|scenarioId|prefill|prefillIntent|ref_id|refId|consent_epoch|consentEpoch|landing_distinct_id|landingDistinctId|distinct_id|distinctId|session_id|sessionId|user_id|userId|gclid|fbclid|msclkid|billing_interval|billingInterval|campaignName|trafficSource|referralId|clickId)/i;
      const consenting = (() => {
        const snapshot = consentSnapshot();
        return snapshot.state === "granted" && Boolean(snapshot.epoch) &&
          !attributionClearedThisLoad;
      })();
      // Unsafe control values never survive a consent decision:
      // url passthrough on, ads redaction off, google signals on,
      // page view forced, or a consent grant that contradicts the
      // recorded decision purges the queued entry whole.
      const unsafeControl = (key, value) => {
        // Restrictive values are always safe; only a permissive
        // value that contradicts the recorded decision purges.
        if (key === "url_passthrough") return value === true && !consenting;
        if (key === "ads_data_redaction") return value === false;
        if (key === "allow_google_signals" ||
            key === "allow_ad_personalization_signals") return value === true;
        if (key === "send_page_view") return !consenting && value === true;
        if (key === "cookie_update") return !consenting && value === true;
        if (key === "cookie_expires") {
          return !consenting && typeof value === "number" && value > 0;
        }
        if (["ad_storage", "ad_user_data", "ad_personalization",
             "personalization_storage"].includes(key)) {
          return value === "granted";
        }
        if (key === "analytics_storage" ||
            key === "functionality_storage") {
          return value === "granted" && !consenting;
        }
        return false;
      };
      const controlKeys = [
        "ads_data_redaction", "url_passthrough",
        "allow_google_signals", "allow_ad_personalization_signals",
        "send_page_view", "cookie_update", "cookie_expires",
        "cookie_domain", "cookie_flags",
      ];
      const entryUnsafe = (entry, depth) => {
        if (depth > 4 || entry === null || entry === undefined) return false;
        if (typeof entry === "string" || typeof entry === "number") {
          return isTombstonedAnyField(entry);
        }
        if (typeof entry !== "object") return false;
        return Object.entries(entry).some(([key, value]) => {
          if (controlKeys.includes(key) && unsafeControl(key, value)) {
            return true;
          }
          if (["ad_storage", "ad_user_data", "ad_personalization",
               "analytics_storage", "functionality_storage",
               "personalization_storage"].includes(key) &&
              unsafeControl(key, value)) return true;
          return entryUnsafe(value, depth + 1);
        });
      };
      for (let i = window.dataLayer.length - 1; i >= 0; i -= 1) {
        const entry = window.dataLayer[i];
        const args = entry && typeof entry === "object" &&
            typeof entry.length === "number" && !Array.isArray(entry) ||
            Array.isArray(entry)
          ? Array.prototype.slice.call(entry)
          : null;
        let purge = false;
        const action = args && typeof args[0] === "string"
          ? args[0].trim().toLowerCase()
          : null;
        if (action) {
          // Renamed or cased actions purge like the real ones:
          // only an exact safe consent or control set entry with
          // safe values may stay queued across a decision.
          if (action === "event" || action === "config" ||
              action === "track" || action === "pageview" ||
              action === "gtm.js" || action === "gtm.dom" ||
              action === "gtm.load") purge = true;
          if (action === "set") {
            purge = typeof args[1] === "string"
              ? !controlKeys.includes(args[1]) ||
                unsafeControl(args[1], args[2])
              : !(args[1] && typeof args[1] === "object" &&
                  Object.keys(args[1]).length > 0 &&
                  Object.entries(args[1]).every(([key, value]) =>
                    controlKeys.includes(key) &&
                    !unsafeControl(key, value)));
          }
          if (action === "consent") {
            const params = args[2] && typeof args[2] === "object"
              ? args[2] : {};
            purge = !["default", "update"].includes(args[1]) ||
              Object.entries(params).some(([key, value]) =>
                unsafeControl(key, value));
          }
          if (!["event", "config", "set", "consent", "js"].includes(action)) {
            purge = true;
          }
          // Tombstoned action name or event name purges whole.
          if (isTombstonedAnyField(args[0]) ||
              (typeof args[1] === "string" &&
               isTombstonedAnyField(args[1]))) purge = true;
        } else if (entry && typeof entry === "object") {
          // GTM object form: { event: ... } and renamed bare
          // values under any key purge on a consent decision.
          if (typeof entry.event === "string" &&
              entry.event !== "gtm.js") purge = true;
        }
        if (!purge && entryUnsafe(entry, 0)) purge = true;
        if (!purge) {
          const rawText = entry && typeof entry === "object"
            ? JSON.stringify(entry)
            : String(entry || "");
          if (attributionText.test(decodeRepeatedly(rawText))) purge = true;
        }
        if (purge) window.dataLayer.splice(i, 1);
      }
    } catch {
      // Queued GA state is best-effort; sender gate still applies.
    }
  }
  function clearContinuityStorage(clearedSource) {
    attributionClearedThisLoad = true;
    window.__liaisonAttributionClearedThisLoad = true;
    const snapshot = consentSnapshot();
    const sources = clearedSource
      ? (Array.isArray(clearedSource) ? clearedSource : [clearedSource])
      : divergentCarriers();
    const tombstoneOk = writeTombstone(sources, snapshot.epoch);
    // In-memory and queued state where feasible: landing sender
    // ephemeral identity and session, window variants, and queued
    // dataLayer entries carrying attribution.
    try {
      if (typeof window.__liaisonClearLandingIdentity === "function") {
        window.__liaisonClearLandingIdentity();
      }
    } catch {
      // Storage inventory below still runs.
    }
    purgePreConsentQueue();
    // Named cleared inventory, not a complete inventory claim:
    // attribution, auth hint, app mirror, landing identity,
    // session, variants, PostHog keys, and named analytics
    // cookies below. Residuals include events already sent, SDK
    // internal queues not exposed to this code, browser history
    // and address bar query, and server logs. The consent record
    // and cleared tombstone remain by design.
    [
      ATTR_STORAGE_KEY,
      AUTH_HINT_KEY,
      AUTH_HINT_EPOCH_KEY,
      APP_CONDUIT_STORAGE_KEY,
      LANDING_DISTINCT_ID_KEY,
      DISTINCT_ID_EPOCH_KEY,
      "liaison_posthog_distinct_record",
      ...VARIANT_KEYS,
      ...VARIANT_KEYS.map((key) => `${key}_epoch`),
    ].forEach(safeRemove);
    try {
      const storage = window.localStorage;
      if (storage && typeof storage.length === "number" && typeof storage.key === "function") {
        const keys = [];
        for (let i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
        keys.forEach((key) => {
          if (key && /^(?:liaison_posthog|ph_|posthog)/i.test(key)) safeRemove(key);
        });
      }
    } catch {
      // Explicit inventory above already ran.
    }
    delete window.__heroVariant;
    delete window.__exp2Variant;
    deleteCookie(ATTR_STORAGE_KEY);
    deleteCookie(AUTH_HINT_KEY);
    deleteCookie(APP_CONDUIT_COOKIE_NAME);
    deleteCookie(LANDING_TRANSPORT_COOKIE_NAME);
    try {
      window.sessionStorage.removeItem("liaison_posthog_session");
      const session = window.sessionStorage;
      if (session && typeof session.length === "number" && typeof session.key === "function") {
        const keys = [];
        for (let i = 0; i < session.length; i += 1) keys.push(session.key(i));
        keys.forEach((key) => {
          if (key && /^(?:liaison_posthog|ph_|posthog|liaison-reply:google-oauth-intent|liaison\.consumed-prefill)/i.test(key)) session.removeItem(key);
        });
      }
    } catch {
      // Ignore storage failures.
    }
    if (!tombstoneOk) {
      // Act and report: this load stays suppressed, the shared
      // in-memory tombstone overlay strips in both senders, and
      // the failure is flagged without any cleared value.
      attributionClearedThisLoad = true;
      window.__liaisonAttributionClearedThisLoad = true;
      window.__liaisonTombstoneWriteFailed = true;
    }
    ANALYTICS_COOKIE_NAMES.forEach(deleteCookie);
    try {
      document.cookie.split(";").forEach((entry) => {
        const name = entry.trim().split("=")[0];
        if (/^(?:_ga|_gid|_gat|_clck|_clsk|ph_)/.test(name)) deleteCookie(name);
      });
    } catch {
      // Named analytics cookies above already ran.
    }
    return tombstoneOk;
  }

  function parseStoredAttribution(raw) {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      const extracted = {};
      [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS, "consent_epoch"].forEach((field) => {
        const match = String(raw).match(
          new RegExp(`"${field}"\\s*:\\s*"([^"]+)"`),
        );
        if (match) extracted[field] = match[1];
      });
      return extracted;
    }
  }

  function currentQueryAttribution() {
    const params = new URLSearchParams(window.location.search);
    const next = {};
    [
      "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
      "document_referrer", "ref_id", "scenario_id", "scenario_surface",
      "prefill", "prefill_message", "prefill_context", "prefill_context_field",
      "prefill_intent", "prefill_tone", "context", "billing_interval",
    ].forEach((key) => {
      const value = params.get(key);
      if (value) next[key] = value;
    });
    return next;
  }

  function queryConsentEpoch() {
    return new URLSearchParams(window.location.search).get("consent_epoch");
  }

  function validatedStoredAttribution(snapshot) {
    const localCopy = parseStoredAttribution(safeGet(ATTR_STORAGE_KEY));
    const cookieCopies = readCookieValues(ATTR_STORAGE_KEY)
      .map(parseStoredAttribution);
    const hasLocal = Object.keys(localCopy).length > 0;
    const hasCookie = cookieCopies.some((copy) => Object.keys(copy).length > 0);
    if (!hasLocal && !hasCookie) return {};
    // Both copies are written together. A single surviving copy is a
    // partial clear and is never trusted or repersisted. Duplicate
    // cookies are decided over the full set, never first match:
    // every copy must carry the current epoch and fields intersect.
    const presentCopies = [
      ...(hasLocal ? [localCopy] : []),
      ...cookieCopies.filter((copy) => Object.keys(copy).length > 0),
    ];
    const singleCopyAdoptable =
      presentCopies.length > 0 &&
      (!hasLocal || cookieCopies.length === 0) &&
      presentCopies.every(
        (copy) => copy.consent_epoch === snapshot.epoch,
      );
    if (singleCopyAdoptable) {
      // Apex/www single copy: localStorage is per-origin, the
      // cookie is root-domain. A legitimate epoch-bound carrier
      // arriving cookie-only (or local-only) reconciles by
      // adopting the agreeing intersection and rewriting both
      // copies; it is never tombstoned for being single.
      const agreedSingle = {};
      [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
        const value = presentCopies[0][key];
        if (value && presentCopies.every((copy) => copy[key] === value)) {
          agreedSingle[key] = value;
        }
      });
      const strippedSingle = stripClearedFields(agreedSingle);
      const resultSingle = {};
      [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
        if (strippedSingle[key]) resultSingle[key] = strippedSingle[key];
      });
      if (Object.keys(resultSingle).length === 0) return {};
      const serializedSingle = JSON.stringify({
        ...resultSingle,
        consent_epoch: snapshot.epoch,
      });
      deleteHostOnlyCookie(ATTR_STORAGE_KEY);
      safeSet(ATTR_STORAGE_KEY, serializedSingle);
      writeCookie(ATTR_STORAGE_KEY, serializedSingle, 30);
      if (
        safeGet(ATTR_STORAGE_KEY) !== serializedSingle ||
        !readCookieValues(ATTR_STORAGE_KEY).every(
          (value) => value === serializedSingle,
        )
      ) {
        // Adoption write failed: fail without poisoning the
        // proven copy; no tombstone, no delete of the source.
        return {};
      }
      return resultSingle;
    }
    const copies = [localCopy, ...cookieCopies];
    if (
      !hasLocal || cookieCopies.length === 0 ||
      copies.some((copy) => copy.consent_epoch !== snapshot.epoch)
    ) {
      // Every partial, single, legacy, or unparseable clear
      // tombstones the values that can be read or extracted.
      writeTombstone(copies, snapshot.epoch);
      safeRemove(ATTR_STORAGE_KEY);
      deleteCookie(ATTR_STORAGE_KEY);
      return {};
    }
    const agreed = {};
    [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
      const value = copies[0][key];
      if (value && copies.every((copy) => copy[key] === value)) {
        agreed[key] = value;
      }
    });
    const stripped = stripClearedFields(agreed);
    const result = {};
    [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
      if (stripped[key]) result[key] = stripped[key];
    });
    const reconciled = { ...result, consent_epoch: snapshot.epoch };
    const serialized = JSON.stringify(reconciled);
    if (copies.some((copy) => JSON.stringify(copy) !== serialized)) {
      // Epoch-bound divergent carriers tombstone before reconcile
      // replaces them, so a later clear inventory is complete and
      // no divergent copy can replay after a re-grant.
      const canonicalCopies = copies.map((copy) => JSON.stringify(copy));
      if (new Set(canonicalCopies).size > 1) {
        // Tombstone only divergent values, never the agreed
        // intersection that reconciles and stays legitimate.
        const divergentSources = copies.map((copy) => {
          const divergent = {};
          [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
            if (copy[key] && copy[key] !== result[key]) {
              divergent[key] = copy[key];
            }
          });
          return divergent;
        }).filter((copy) => Object.keys(copy).length > 0);
        if (divergentSources.length > 0) {
          writeTombstone(divergentSources, snapshot.epoch);
        }
      }
      if (Object.keys(result).length === 0) {
        safeRemove(ATTR_STORAGE_KEY);
        deleteCookie(ATTR_STORAGE_KEY);
        return {};
      }
      deleteHostOnlyCookie(ATTR_STORAGE_KEY);
      safeSet(ATTR_STORAGE_KEY, serialized);
      writeCookie(ATTR_STORAGE_KEY, serialized, 30);
      if (
        safeGet(ATTR_STORAGE_KEY) !== serialized ||
        !readCookieValues(ATTR_STORAGE_KEY).every((value) => value === serialized)
      ) {
        safeRemove(ATTR_STORAGE_KEY);
        deleteCookie(ATTR_STORAGE_KEY);
        return {};
      }
    }
    return result;
  }

  function currentAttribution() {
    checkEpochChange();
    const snapshot = consentSnapshot();
    if (snapshot.state !== "granted" || !snapshot.epoch || attributionClearedThisLoad) {
      return {};
    }
    const stored = validatedStoredAttribution(snapshot);
    const fromQuery = normalizeCarrier(currentQueryAttribution());
    const queryAttribution = {};
    ATTRIBUTION_KEYS.forEach((key) => {
      if (fromQuery[key]) queryAttribution[key] = fromQuery[key];
    });
    const hasQueryAttribution = Object.keys(queryAttribution).length > 0;
    const urlEpoch = queryConsentEpoch();
    // Atomic carrier rule: query attribution, when present and
    // allowed, is the whole carrier and no stored field is
    // inherited. A rejected carrier (epoch mismatch) contributes
    // nothing, including billing and referrer. Tombstoned fields
    // strip field by field from an otherwise allowed carrier.
    if (hasQueryAttribution) {
      if (urlEpoch && urlEpoch !== snapshot.epoch) {
        return stored;
      }
      const stripped = stripClearedFields({ ...queryAttribution, ...fromQuery });
      const result = {};
      ATTRIBUTION_KEYS.forEach((key) => {
        if (stripped[key]) result[key] = stripped[key];
      });
      if (stripped.billing_interval) result.billing_interval = stripped.billing_interval;
      if (!result.document_referrer && document.referrer) {
        const referrerOrigin = referrerOriginOnly(document.referrer);
        if (referrerOrigin) {
          const withReferrer = stripClearedFields({
            ...result,
            document_referrer: referrerOrigin,
          });
          if (withReferrer.document_referrer) {
            result.document_referrer = withReferrer.document_referrer;
          }
        }
      }
      return result;
    }
    const result = { ...stored };
    if (urlEpoch && urlEpoch !== snapshot.epoch) {
      // Epoch-rejected functional-only carrier: billing and
      // referrer from the query do not ride with stored proof.
      return result;
    }
    // Billing-only query functional rides with proven stored
    // attribution; a tombstoned billing value strips.
    if (fromQuery.billing_interval) {
      const stripped = stripClearedFields({
        billing_interval: fromQuery.billing_interval,
      });
      if (stripped.billing_interval) {
        result.billing_interval = stripped.billing_interval;
      } else {
        delete result.billing_interval;
      }
    }
    if (!result.document_referrer && document.referrer && !urlEpoch) {
      const referrerOrigin = referrerOriginOnly(document.referrer);
      if (referrerOrigin) {
        const withReferrer = stripClearedFields({
          ...result,
          document_referrer: referrerOrigin,
        });
        if (withReferrer.document_referrer) {
          result.document_referrer = withReferrer.document_referrer;
        }
      }
    }
    return result;
  }

  function clearStoredAttributionOnly() {
    safeRemove(ATTR_STORAGE_KEY);
    deleteCookie(ATTR_STORAGE_KEY);
  }
  function captureAttribution(extra = {}) {
    checkEpochChange();
    const snapshot = consentSnapshot();
    if (snapshot.state !== "granted" || !snapshot.epoch || attributionClearedThisLoad) {
      return;
    }
    const queryParams = new URLSearchParams(window.location.search);
    const hasQueryCarrier = [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS,
      "consent_epoch"].some((key) => queryParams.has(key));
    const queryCarrier = normalizeCarrier(currentQueryAttribution());
    const hasQueryAttribution = ATTRIBUTION_KEYS.some((key) => queryCarrier[key]);
    const queryEpoch = queryConsentEpoch();
    const hasQueryFunctional = FUNCTIONAL_KEYS.some((key) => queryCarrier[key]);
    if (
      queryEpoch && queryEpoch !== snapshot.epoch &&
      (hasQueryAttribution || hasQueryFunctional ||
        Object.values(extra || {}).some(Boolean))
    ) {
      // Rejected carrier, attribution or functional-only:
      // functional fields and page extras riding with it never
      // capture or launder into a fresh carrier, and the old
      // stored carrier clears atomically.
      clearStoredAttributionOnly();
      return;
    }
    const hasQueryValue = [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].some(
      (key) => queryCarrier[key],
    );
    const hasExtraValue = Object.values(extra || {}).some(Boolean);
    if (hasQueryCarrier && !hasQueryValue && !hasExtraValue) {
      clearStoredAttributionOnly();
      return;
    }
    const safeExtra = normalizeCarrier({ ...extra });
    delete safeExtra.consent_epoch;
    const extraAttribution = ATTRIBUTION_KEYS.some((key) => safeExtra[key]);
    const extraFunctional = FUNCTIONAL_KEYS.some((key) => safeExtra[key]);
    let next;
    if (extraAttribution) {
      // Atomic by provenance group: core attribution, scenario
      // pair, and functional each replace whole. A page scenario
      // extra may ride with proven core utm, but scenario id and
      // surface never mix across carriers and stored functional
      // never rides unless the extra carrier carries it.
      next = { ...currentAttribution() };
      const coreKeys = ["utm_source", "utm_medium", "utm_campaign",
        "utm_term", "utm_content", "document_referrer", "ref_id"];
      const scenarioKeys = ["scenario_id", "scenario_surface"];
      if (coreKeys.some((key) => safeExtra[key])) {
        coreKeys.forEach((key) => delete next[key]);
      }
      if (scenarioKeys.some((key) => safeExtra[key])) {
        scenarioKeys.forEach((key) => delete next[key]);
      }
      FUNCTIONAL_KEYS.forEach((key) => delete next[key]);
      Object.assign(next, safeExtra);
    } else if (extraFunctional) {
      // Functional click provenance: a billing or prefill click on
      // this page may ride with proven current attribution, with
      // functional fields replaced whole by the click carrier.
      next = { ...currentAttribution() };
      FUNCTIONAL_KEYS.forEach((key) => delete next[key]);
      Object.assign(next, safeExtra);
    } else {
      next = { ...currentAttribution() };
    }
    delete next.consent_epoch;
    next = stripClearedFields(next);
    const clean = {};
    [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS].forEach((key) => {
      if (next[key]) clean[key] = next[key];
    });
    if (Object.keys(clean).length === 0) {
      // Explicit empty capture clears the old stored carrier both
      // copies. An ordinary init or grant capture with no query
      // carrier and no extra leaves a stored handoff alone.
      if (hasQueryCarrier || Object.keys(extra || {}).length > 0) {
        clearStoredAttributionOnly();
      }
      return;
    }
    if (Object.keys(clean).length > 0) {
      const stored = { ...clean, consent_epoch: snapshot.epoch };
      const serialized = JSON.stringify(stored);
      deleteHostOnlyCookie(ATTR_STORAGE_KEY);
      safeSet(ATTR_STORAGE_KEY, serialized);
      writeCookie(ATTR_STORAGE_KEY, serialized, 30);
      if (
        safeGet(ATTR_STORAGE_KEY) !== serialized ||
        readCookieValues(ATTR_STORAGE_KEY).length === 0 ||
        !readCookieValues(ATTR_STORAGE_KEY).every((value) => value === serialized)
      ) {
        safeRemove(ATTR_STORAGE_KEY);
        deleteCookie(ATTR_STORAGE_KEY);
      }
    }
  }

  function hasSessionHint() {
    checkEpochChange();
    const params = new URLSearchParams(window.location.search);
    const session = params.get("session");
    const snapshot = consentSnapshot();
    if (session === "1" || session === "0") {
      if (snapshot.state === "granted" && snapshot.epoch && !attributionClearedThisLoad) {
        safeSet(AUTH_HINT_KEY, session);
        safeSet(AUTH_HINT_EPOCH_KEY, snapshot.epoch);
        deleteHostOnlyCookie(AUTH_HINT_KEY);
        writeCookie(AUTH_HINT_KEY, session, session === "1" ? 14 : 1);
      }
      return session === "1";
    }
    if (snapshot.state !== "granted" || !snapshot.epoch || attributionClearedThisLoad) {
      return false;
    }
    // Duplicate hint copies must agree over the full set: local
    // and every cookie copy, epoch bound. Divergence is no hint.
    // A root-domain cookie hint with no local epoch binding is
    // unprovenanced: it may predate an intermediate decline and
    // re-grant, so no epoch is minted for it here and it is not
    // adopted. Only a hint written under the current epoch, with
    // the local binding to prove it, counts.
    const cookieHints = readCookieValues(AUTH_HINT_KEY);
    return safeGet(AUTH_HINT_EPOCH_KEY) === snapshot.epoch &&
      safeGet(AUTH_HINT_KEY) === "1" &&
      cookieHints.length > 0 &&
      cookieHints.every((value) => value === "1");
  }

  function buildAppUrl(path, extraParams = {}) {
    checkEpochChange();
    const url = new URL(path, APP_ORIGIN);
    const snapshot = consentSnapshot();
    const consented = snapshot.state === "granted" && Boolean(snapshot.epoch) && !attributionClearedThisLoad;
    // Uniform carrier stripping for attribution already in the
    // path query: click ids always strip; attribution strips
    // unless consented with a matching epoch and not tombstoned;
    // functional strips when tombstoned or not consented epoch
    // bound carriers. No epoch is minted for path attribution.
    const pathEpoch = url.searchParams.get("consent_epoch");
    const pathAttribution = {};
    ATTRIBUTION_KEYS.forEach((key) => {
      const value = url.searchParams.get(key);
      if (value) pathAttribution[key] = value;
    });
    const pathAttributionAllowed =
      consented && pathEpoch === snapshot.epoch &&
      !isClearedReplay(pathAttribution);
    const pathFunctionalPresent = FUNCTIONAL_KEYS.some(
      (key) => url.searchParams.get(key),
    );
    const pathCarrierRejected =
      (Object.keys(pathAttribution).length > 0 || pathFunctionalPresent) &&
      ((pathEpoch && pathEpoch !== snapshot.epoch) ||
        (Object.keys(pathAttribution).length > 0 &&
          (snapshot.state === "declined" || attributionClearedThisLoad)));
    if (!pathAttributionAllowed) {
      ATTRIBUTION_KEYS.forEach((key) => url.searchParams.delete(key));
    }
    if (pathCarrierRejected) {
      // Rejected carrier functional never launders into the link.
      FUNCTIONAL_KEYS.forEach((key) => url.searchParams.delete(key));
    }
    CLICK_ID_KEYS.forEach((key) => url.searchParams.delete(key));
    url.searchParams.delete(LANDING_DISTINCT_ID_PARAM);
    const pathFunctional = {};
    FUNCTIONAL_KEYS.forEach((key) => {
      const value = url.searchParams.get(key);
      if (value) pathFunctional[key] = value;
    });
    const strippedPathFunctional = stripClearedFields(pathFunctional);
    FUNCTIONAL_KEYS.forEach((key) => {
      if (pathFunctional[key] && !strippedPathFunctional[key]) {
        url.searchParams.delete(key);
      }
    });
    const attribution = { ...currentAttribution() };
    delete attribution.billing_interval;
    // Extra params allowlist: unknown, email, ref, token, and
    // custom click params never ride an app link.
    const cleanExtraParams = {};
    [...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS, "consent_epoch"].forEach((key) => {
      if (extraParams[key] !== undefined) cleanExtraParams[key] = extraParams[key];
    });
    extraParams = cleanExtraParams;
    if (
      pathCarrierRejected ||
      (extraParams.consent_epoch && extraParams.consent_epoch !== snapshot.epoch)
    ) {
      // Epoch-rejected extras, functional-only included, capture
      // nothing into the link.
      FUNCTIONAL_KEYS.forEach((key) => delete extraParams[key]);
      ATTRIBUTION_KEYS.forEach((key) => delete extraParams[key]);
    }
    delete extraParams.consent_epoch;
    const extraAttribution = ATTRIBUTION_KEYS.some((key) => extraParams[key]);
    const extraFunctional = FUNCTIONAL_KEYS.some((key) => extraParams[key]);
    // Atomic provenance: extra attribution replaces current
    // attribution whole; functional extras replace functional
    // fields whole and may ride with proven attribution. Billing
    // never forwards for a decliner or after a same-load clear.
    let merged;
    if (extraAttribution) {
      merged = { ...attribution };
      const coreKeys = ["utm_source", "utm_medium", "utm_campaign",
        "utm_term", "utm_content", "document_referrer", "ref_id"];
      const scenarioKeys = ["scenario_id", "scenario_surface"];
      if (coreKeys.some((key) => extraParams[key])) {
        coreKeys.forEach((key) => delete merged[key]);
      }
      if (scenarioKeys.some((key) => extraParams[key])) {
        scenarioKeys.forEach((key) => delete merged[key]);
      }
      FUNCTIONAL_KEYS.forEach((key) => delete merged[key]);
      Object.assign(merged, extraParams);
    } else if (extraFunctional) {
      merged = { ...attribution };
      FUNCTIONAL_KEYS.forEach((key) => delete merged[key]);
      Object.assign(merged, extraParams);
    } else {
      merged = { ...attribution, ...extraParams };
    }
    if (!consented) {
      ATTRIBUTION_KEYS.forEach((key) => delete merged[key]);
      delete merged.consent_epoch;
    }
    if (snapshot.state === "declined" || attributionClearedThisLoad) {
      delete merged.billing_interval;
      url.searchParams.delete("billing_interval");
    }
    const strippedMerged = stripClearedFields(merged);
    Object.entries(strippedMerged).forEach(([key, value]) => {
      if (value && key !== "consent_epoch") url.searchParams.set(key, String(value));
    });
    if (
      consented &&
      ATTRIBUTION_KEYS.some((key) => url.searchParams.has(key)) &&
      (pathAttributionAllowed || ATTRIBUTION_KEYS.some((key) => strippedMerged[key]))
    ) {
      url.searchParams.set("consent_epoch", snapshot.epoch);
    } else {
      url.searchParams.delete("consent_epoch");
    }
    // Unknown query allowlist for app links.
    const allowedParams = new Set([
      ...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS, "consent_epoch", "new_thread",
    ]);
    [...url.searchParams.keys()].forEach((key) => {
      if (!allowedParams.has(key)) url.searchParams.delete(key);
    });
    return url.toString();
  }

  function getLinkExtraParams(link) {
    const extraParams = {};
    const billingInterval = link.getAttribute("data-billing-interval");
    const billingSnapshot = consentSnapshot();

    if (
      (billingInterval === "month" || billingInterval === "year") &&
      billingSnapshot.state !== "declined" &&
      !attributionClearedThisLoad
    ) {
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
    ];

    const snapshot = consentSnapshot();
    const scenarioAttributionAllowed =
      snapshot.state === "granted" && Boolean(snapshot.epoch) && !attributionClearedThisLoad;
    prefillMap.forEach(([attr, paramKey, maxLen]) => {
      if (
        (paramKey === "scenario_id" || paramKey === "scenario_surface") &&
        !scenarioAttributionAllowed
      ) {
        return;
      }
      const raw = link.getAttribute(attr);
      if (raw && raw.trim()) {
        extraParams[paramKey] = raw.trim().slice(0, maxLen);
      }
    });

    return extraParams;
  }

  function sanitizeDestinationForAnalytics(href) {
    if (!href) return "";
    const snapshot = consentSnapshot();
    const consented =
      snapshot.state === "granted" && Boolean(snapshot.epoch) &&
      !attributionClearedThisLoad;
    return sanitizeDestinationValue(href, consented);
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
      .querySelectorAll("a[href]")
      .forEach((link) => {
        if (
          link.hasAttribute("data-app-link") ||
          link.hasAttribute("data-session-primary") ||
          link.hasAttribute("data-session-secondary")
        ) {
          return;
        }

        const rawBaseHref = link.dataset.baseHref || link.getAttribute("href");
        if (!rawBaseHref) {
          return;
        }

        try {
          const url = new URL(rawBaseHref);
          // Exact origin check: lookalike hosts that merely start
          // with the app origin string never hydrate.
          if (url.origin !== APP_ORIGIN) return;
          const snapshot = consentSnapshot();
          const consented = snapshot.state === "granted" && Boolean(snapshot.epoch) && !attributionClearedThisLoad;
          const baseEpoch = url.searchParams.get("consent_epoch");
          const baseAttribution = {};
          ATTRIBUTION_KEYS.forEach((key) => {
            const value = url.searchParams.get(key);
            if (value) baseAttribution[key] = value;
          });
          // Base href attribution with no epoch, a mismatched
          // epoch, no consent, or a tombstone match strips whole
          // and is never minted an epoch. Click ids strip always.
          const baseAllowed =
            consented && baseEpoch === snapshot.epoch &&
            !isClearedReplay(baseAttribution);
          const baseFunctionalPresent = FUNCTIONAL_KEYS.some(
            (key) => url.searchParams.get(key),
          );
          const baseCarrierRejected =
            (Object.keys(baseAttribution).length > 0 ||
              baseFunctionalPresent) &&
            ((baseEpoch && baseEpoch !== snapshot.epoch) ||
              (Object.keys(baseAttribution).length > 0 &&
                (snapshot.state === "declined" ||
                  attributionClearedThisLoad)));
          if (!baseAllowed) {
            ATTRIBUTION_KEYS.forEach((key) => url.searchParams.delete(key));
          }
          if (baseCarrierRejected) {
            FUNCTIONAL_KEYS.forEach((key) => url.searchParams.delete(key));
          }
          CLICK_ID_KEYS.forEach((key) => url.searchParams.delete(key));
          url.searchParams.delete(LANDING_DISTINCT_ID_PARAM);
          const baseFunctional = {};
          FUNCTIONAL_KEYS.forEach((key) => {
            const value = url.searchParams.get(key);
            if (value) baseFunctional[key] = value;
          });
          const strippedBaseFunctional = stripClearedFields(baseFunctional);
          FUNCTIONAL_KEYS.forEach((key) => {
            if (baseFunctional[key] && !strippedBaseFunctional[key]) {
              url.searchParams.delete(key);
            }
          });
          // The retained base href is the stripped URL, so cleared
          // attribution does not linger in the DOM dataset.
          const strippedBase = new URL(url.toString());
          ATTRIBUTION_KEYS.forEach((key) => strippedBase.searchParams.delete(key));
          strippedBase.searchParams.delete("consent_epoch");
          link.dataset.baseHref = strippedBase.toString();

          const extraParams = getLinkExtraParams(link);
          const extraAttribution = ATTRIBUTION_KEYS.some((key) => extraParams[key]);
          const linkBillingInterval = link.getAttribute("data-billing-interval");
          const allowBilling =
            linkBillingInterval === "month" || linkBillingInterval === "year";
          if (snapshot.state === "declined" || attributionClearedThisLoad) {
            url.searchParams.delete("billing_interval");
          }
          if (!baseAllowed) {
            Object.entries(attribution).forEach(([key, value]) => {
              if (key === "billing_interval" && !allowBilling) return;
              if (
                extraAttribution &&
                (key === "scenario_id" || key === "scenario_surface")
              ) return;
              if (value && !url.searchParams.has(key)) url.searchParams.set(key, String(value));
            });
          }
          const strippedExtra = baseCarrierRejected
            ? {}
            : stripClearedFields(extraParams);
          Object.entries(strippedExtra).forEach(([key, value]) => {
            if (value) url.searchParams.set(key, String(value));
          });
          if (
            consented &&
            ATTRIBUTION_KEYS.some((key) => url.searchParams.has(key)) &&
            (baseAllowed || extraAttribution ||
              ATTRIBUTION_KEYS.some((key) => attribution[key]))
          ) {
            url.searchParams.set("consent_epoch", snapshot.epoch);
          } else {
            url.searchParams.delete("consent_epoch");
          }
          const allowedParams = new Set([
            ...ATTRIBUTION_KEYS, ...FUNCTIONAL_KEYS, "consent_epoch",
            "new_thread",
          ]);
          [...url.searchParams.keys()].forEach((key) => {
            if (!allowedParams.has(key)) url.searchParams.delete(key);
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
    checkEpochChange();
    const snapshot = consentSnapshot();
    if (snapshot.state !== "granted" || !snapshot.epoch || attributionClearedThisLoad) {
      return null;
    }
    const stored = safeGet(LANDING_DISTINCT_ID_KEY);
    if (!stored || !LANDING_DISTINCT_ID_PATTERN.test(stored)) return null;
    // The stored id must be bound to the current consent epoch. A
    // legacy plain id with no epoch record, or an id from a cleared
    // epoch, never transports after decline and re-grant.
    const recordRaw = safeGet("liaison_posthog_distinct_record");
    let recordAgrees = false;
    if (recordRaw) {
      try {
        const record = JSON.parse(recordRaw);
        if (record.id !== stored || record.epoch !== snapshot.epoch) return null;
        recordAgrees = true;
      } catch {
        return null;
      }
    }
    if (safeGet(DISTINCT_ID_EPOCH_KEY) !== snapshot.epoch) {
      // Single-copy adopt: an agreeing distinct record proves the
      // epoch binding when the epoch key alone is missing.
      if (recordAgrees && !safeGet(DISTINCT_ID_EPOCH_KEY)) {
        safeSet(DISTINCT_ID_EPOCH_KEY, snapshot.epoch);
      } else {
        return null;
      }
    } else if (!recordRaw) {
      safeSet(
        "liaison_posthog_distinct_record",
        JSON.stringify({ id: stored, epoch: snapshot.epoch }),
      );
    }
    const tombstone = readTombstone();
    if (tombstone && tombstone.epoch && tombstone.epoch === snapshot.epoch) return null;
    return stored;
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
      // Before navigation, rehydrate this link against consent as
      // it stands now, so a cross-tab decline or epoch change after
      // page load strips decorated attribution before the click
      // leaves. A legacy or crafted transport param is stripped and
      // never used.
      try {
        hydrateSessionButtons();
        hydrateAppLinks();
      } catch {
        // Rehydration must never break navigation.
      }
      const refreshedHref = link.getAttribute("href") || href;
      try {
        const refreshed = new URL(refreshedHref, window.location.origin);
        if (refreshed.searchParams.has(LANDING_DISTINCT_ID_PARAM)) {
          refreshed.searchParams.delete(LANDING_DISTINCT_ID_PARAM);
          link.setAttribute("href", refreshed.toString());
        }
      } catch {
        // Leave malformed hrefs untouched.
      }
      try {
        const landingDistinctId = landingDistinctIdForHandoff();
        if (landingDistinctId) {
          const snapshot = consentSnapshot();
          const transport = JSON.stringify({
            id: landingDistinctId,
            consent_epoch: snapshot.epoch,
          });
          writeCookie(
            LANDING_TRANSPORT_COOKIE_NAME,
            transport,
            LANDING_TRANSPORT_COOKIE_DAYS,
          );
          if (readCookieValues(LANDING_TRANSPORT_COOKIE_NAME).includes(transport)) {
            deleteHostOnlyCookie(LANDING_TRANSPORT_COOKIE_NAME);
          } else {
            deleteCookie(LANDING_TRANSPORT_COOKIE_NAME);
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
          const snapshot = consentSnapshot();
          const consented = snapshot.state === "granted" && Boolean(snapshot.epoch) && !attributionClearedThisLoad;
          trackLandingEvent("landing_demo_prefill_cta_clicked", {
            cta_surface: ctaSurface,
            ...(consented ? {
              context: link.getAttribute("data-context") || undefined,
              scenario_id: link.getAttribute("data-scenario-id") || undefined,
              scenario_surface: link.getAttribute("data-scenario-surface") || undefined,
              prefill_intent: link.getAttribute("data-prefill-intent") || undefined,
              prefill_tone: link.getAttribute("data-prefill-tone") || undefined,
            } : {}),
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

    const clearedSources = continuityEnabled ? null : divergentCarriers();
    const writeVerified = writeConsent(nextConsent);
    // Fail closed when the consent write cannot be read back: a
    // grant that did not land captures and transports nothing, and
    // a decline that did not land still clears and suppresses this
    // load. The verified snapshot, not the requested state, governs.
    const effectiveEnabled = continuityEnabled && writeVerified &&
      consentSnapshot().state === "granted" &&
      consentSnapshot().epoch === consentEpoch;

    // Purge the pre-consent queue before any grant can load GTM
    // and replay it, and before a decline leaves it queued.
    purgePreConsentQueue();
    updateGoogleConsent(effectiveEnabled);
    syncClarityConsent(effectiveEnabled);

    if (effectiveEnabled) {
      captureAttribution();
    } else {
      clearContinuityStorage(clearedSources || divergentCarriers());
    }
    // Track after clear or capture, through the allowlist sender
    // gate, so the cookie action event itself carries no cleared
    // attribution and is not wiped as queued state.
    trackLandingEvent("landing_cookie_action", {
      action: continuityEnabled ? "accept_all" : "necessary_only",
    });

    const banner = document.querySelector("[data-cookie-banner]");
    if (banner) {
      banner.hidden = true;
      banner.style.display = "none";
    }

    hydrateSessionButtons();
    hydrateAppLinks();
    renderCookiePreferenceUI(writeVerified ? nextConsent : readConsent(), {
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
      } else {
        banner.hidden = false;
        banner.style.display = "";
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

  let lastConsentSignature = JSON.stringify(consentSnapshot());
  let lastTombstoneSignature = [
    safeGet(CLEARED_TOMBSTONE_KEY) || "",
    ...readCookieValues(CLEARED_TOMBSTONE_KEY),
    ...readCookieValues("liaison_prefill_consumed"),
  ].join("|");
  function rehydrateOnConsentChange(force = false) {
    const snapshot = consentSnapshot();
    const signature = JSON.stringify(snapshot);
    const tombstoneSignature = [
      safeGet(CLEARED_TOMBSTONE_KEY) || "",
      ...readCookieValues(CLEARED_TOMBSTONE_KEY),
      ...readCookieValues("liaison_prefill_consumed"),
    ].join("|");
    const tombstoneChanged = tombstoneSignature !== lastTombstoneSignature;
    if (!force && signature === lastConsentSignature && !tombstoneChanged) return;
    lastConsentSignature = signature;
    lastTombstoneSignature = tombstoneSignature;
    if (snapshot.state === "declined") {
      clearContinuityStorage();
    } else {
      // Epoch change with no observed decline: missed
      // intermediate decline while frozen or in BFCache.
      checkEpochChange();
    }
    updateGoogleConsent(snapshot.state === "granted" && !attributionClearedThisLoad);
    syncClarityConsent(snapshot.state === "granted" && !attributionClearedThisLoad);
    hydrateSessionButtons();
    hydrateAppLinks();
    renderCookiePreferenceUI(snapshot.consent);
  }

  function initCrossTabConsentWatch() {
    if (typeof window.addEventListener === "function") {
      window.addEventListener("storage", (event) => {
        if (!event || !event.key || [
          COOKIE_CONSENT_KEY, ATTR_STORAGE_KEY, CLEARED_TOMBSTONE_KEY,
          LANDING_DISTINCT_ID_KEY, APP_CONDUIT_STORAGE_KEY,
          "liaison_prefill_consumed",
        ].includes(event.key)) {
          // Tombstone-only changes strip hrefs immediately, with
          // no click and no consent signature change required.
          rehydrateOnConsentChange(
            event && event.key === CLEARED_TOMBSTONE_KEY,
          );
        }
      });
      window.addEventListener("focus", rehydrateOnConsentChange);
      window.addEventListener("pageshow", rehydrateOnConsentChange);
    }
    if (typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.visibilityState || document.visibilityState === "visible") {
          rehydrateOnConsentChange();
        }
      });
    }
  }

  // GTM and generate_lead gate: wrap gtag so event calls that
  // bypass trackLandingEvent (inline generate_lead, future inline
  // events) route through the same allowlist sanitizer and
  // consent state. Consent and set calls pass through. Residual,
  // named plainly: the GTM container configuration lives outside
  // this repo, its built-in pageview and auto-event tags read the
  // page URL directly, and direct dataLayer.push calls bypass
  // this wrapper. GTM itself loads only under granted consent
  // through the head loader, consent mode defaults denied, and
  // url_passthrough stays consent-dynamic; a container loaded
  // under grant and then declined in the same load is governed
  // by the consent update, not unloaded.
  function wrapGtagForConsent() {
    if (typeof window.gtag !== "function" || window.__liaisonGtagWrapped) {
      return;
    }
    const originalGtag = window.gtag;
    window.__liaisonGtagWrapped = true;
    const consentingNow = () => {
      checkEpochChange();
      const snapshot = consentSnapshot();
      return snapshot.state === "granted" && Boolean(snapshot.epoch) &&
        !attributionClearedThisLoad;
    };
    // set and config sanitize: page_location strips to path
    // unless granted (allowlisted attribution query only then),
    // page_referrer is origin only and only when granted, and
    // attribution or identifier keys drop for a decliner.
    // Allowlist boundary identical to the early head wrapper:
    // camelCase, renamed, and unknown direct keys drop whole in
    // set and config, attribution rides only under granted
    // consent bound to the carrier epoch, and every string is
    // tombstone checked as a bare value under every field name.
    const GTAG_ALLOWLIST = new Set([
      ...LANDING_EVENT_ALLOWLIST,
      "content_type", "item_id", "transport_type", "page_location",
      "page_referrer", "page_title", "send_page_view",
      "ads_data_redaction", "url_passthrough", "cookie_flags",
      "cookie_domain", "cookie_expires", "cookie_update",
      "allow_google_signals", "allow_ad_personalization_signals",
      "value", "currency",
    ]);
    // Control keys clamp to consent-derived safe values in every
    // subcommand: a caller cannot turn url passthrough or google
    // signals on, ads redaction off, or force a page view for a
    // decliner, and cookie controls drop for a decliner.
    const GTAG_CONTROL_KEYS = new Set([
      "ads_data_redaction", "url_passthrough", "cookie_flags",
      "cookie_domain", "cookie_expires", "cookie_update",
      "allow_google_signals", "allow_ad_personalization_signals",
      "send_page_view",
    ]);
    const clampGtagControl = (key, value, consenting) => {
      if (key === "ads_data_redaction") return true;
      if (key === "url_passthrough") return consenting === true;
      if (key === "allow_google_signals" ||
          key === "allow_ad_personalization_signals") return false;
      if (key === "send_page_view") return consenting ? value === true : false;
      if (!consenting) return undefined;
      if (key === "cookie_expires") {
        return typeof value === "number" && value >= 0 && value <= 63072000
          ? value : undefined;
      }
      if (key === "cookie_domain") {
        return value === "liaisonreply.com" ||
          value === ".liaisonreply.com" ? value : undefined;
      }
      if (key === "cookie_flags") {
        return typeof value === "string" &&
          /^SameSite=(Lax|Strict)(;Secure)?$/i.test(value.trim())
          ? value : undefined;
      }
      if (key === "cookie_update") return value === true;
      return undefined;
    };
    const sanitizeGtagParams = (params, consenting) => {
      const clean = {};
      if (!params || typeof params !== "object") return clean;
      const snapshot = consentSnapshot();
      const carrierEpoch = typeof params.consent_epoch === "string"
        ? params.consent_epoch
        : typeof params.consentEpoch === "string"
          ? params.consentEpoch
          : null;
      const epochMismatch = Boolean(
        carrierEpoch && (!consenting || carrierEpoch !== snapshot.epoch),
      );
      Object.entries(params).forEach(([key, value]) => {
        if (!GTAG_ALLOWLIST.has(key)) return;
        if (LANDING_ATTRIBUTION_EVENT_KEYS.has(key) &&
            (!consenting || epochMismatch)) return;
        if (!isMethodEnumValue(key, value) &&
            (typeof value === "string" && value ||
            typeof value === "number") && isTombstonedAnyField(value)) return;
        if (GTAG_CONTROL_KEYS.has(key)) {
          const clamped = clampGtagControl(key, value, consenting);
          if (clamped !== undefined) clean[key] = clamped;
          return;
        }
        if (key === "page_location" || key === "destination_path") {
          clean[key] = sanitizeDestinationValue(
            String(value),
            consenting && !epochMismatch,
          );
          return;
        }
        if (key === "page_referrer" || key === "document_referrer" ||
            key === "referring_domain") {
          if (!consenting || epochMismatch) return;
          const origin = referrerOriginOnly(String(value));
          if (origin) {
            clean[key] = key === "referring_domain"
              ? new URL(origin).hostname
              : origin;
          }
          return;
        }
        if (typeof value === "string") {
          const decoded = decodeRepeatedly(value);
          const urlLike =
            /^(?:https?:\/\/|\/)/.test(decoded.trim()) ||
            decoded.includes("://");
          if (urlLike) {
            clean[key] = sanitizeDestinationValue(
              decoded,
              consenting && !epochMismatch,
            );
          } else if (LANDING_ATTRIBUTION_EVENT_KEYS.has(key)) {
            clean[key] = canonicalSenderValue(value);
          } else {
            clean[key] = scrubFreeTextAttribution(value);
          }
        } else if (
          typeof value === "number" || typeof value === "boolean" ||
          value === null
        ) {
          clean[key] = value;
        }
      });
      return clean;
    };
    window.gtag = function (...args) {
      // Subcommand allowlist: event, config, set, consent, and js
      // only. Unknown or renamed subcommands drop whole, consent
      // values clamp to the recorded decision so a caller cannot
      // override a decline, and a tombstoned event name drops.
      const command = typeof args[0] === "string" ? args[0] : null;
      if (!["event", "config", "set", "consent", "js"].includes(command)) {
        return undefined;
      }
      if (command === "js") {
        return originalGtag.call(window, "js",
          args[1] instanceof Date || typeof args[1] === "number"
            ? args[1] : new Date());
      }
      if (command === "consent") {
        if (!["default", "update"].includes(args[1])) return undefined;
        const consenting = consentingNow() && args[1] === "update";
        const params = args[2] && typeof args[2] === "object" ? args[2] : {};
        const clean = {
          ad_storage: "denied",
          ad_user_data: "denied",
          ad_personalization: "denied",
          analytics_storage: consenting ? "granted" : "denied",
          functionality_storage: consenting ? "granted" : "denied",
          personalization_storage: "denied",
          security_storage: "granted",
        };
        if (typeof params.wait_for_update === "number" &&
            params.wait_for_update >= 0 && params.wait_for_update <= 2000) {
          clean.wait_for_update = params.wait_for_update;
        }
        return originalGtag.call(window, "consent", args[1], clean);
      }
      if (command === "event" && !internalGtagCall) {
        if (typeof args[1] !== "string" || !args[1] ||
            isTombstonedAnyField(args[1])) return undefined;
        const consenting = consentingNow();
        const payload = args[2] && typeof args[2] === "object" ? args[2] : {};
        const sanitized = sanitizeLandingEventPayload(payload, consenting);
        if (payload.transport_type === "beacon") {
          sanitized.transport_type = "beacon";
        }
        const gtagOnly = sanitizeGtagParams(
          {
            content_type: payload.content_type,
            item_id: payload.item_id,
            page_title: payload.page_title,
            page_location: payload.page_location,
            page_referrer: payload.page_referrer,
            value: payload.value,
            currency: payload.currency,
            send_page_view: payload.send_page_view,
            url_passthrough: payload.url_passthrough,
            ads_data_redaction: payload.ads_data_redaction,
            allow_google_signals: payload.allow_google_signals,
            allow_ad_personalization_signals:
              payload.allow_ad_personalization_signals,
            consent_epoch: payload.consent_epoch,
            consentEpoch: payload.consentEpoch,
          },
          consenting,
        );
        Object.assign(sanitized, gtagOnly);
        // Decliner control keys drop from the event itself; the
        // clamped set and consent state govern GA behavior.
        if (!consenting) {
          GTAG_CONTROL_KEYS.forEach((key) => delete sanitized[key]);
        }
        return originalGtag.call(window, "event", args[1], sanitized);
      }
      if (command === "config" && !internalGtagCall) {
        if (typeof args[1] !== "string" ||
            !/^(G|GT|AW|DC)-[A-Z0-9-]+$/i.test(args[1]) ||
            isTombstonedAnyField(args[1])) return undefined;
        return originalGtag.call(
          window,
          "config",
          args[1],
          sanitizeGtagParams(args[2], consentingNow()),
        );
      }
      if (command === "set" && !internalGtagCall) {
        const consenting = consentingNow();
        if (typeof args[1] === "string") {
          const single = sanitizeGtagParams({ [args[1]]: args[2] }, consenting);
          if (!(args[1] in single)) return undefined;
          return originalGtag.call(window, "set", args[1], single[args[1]]);
        }
        return originalGtag.call(
          window,
          "set",
          sanitizeGtagParams(args[1], consenting),
        );
      }
      return originalGtag.apply(window, args);
    };
  }
  wrapGtagForConsent();
  // Variant seen-epoch init at load, before any event can attach
  // a variant: a later epoch change marks the window variant
  // stale instead of initializing seen to the new epoch.
  {
    const initialSnapshot = consentSnapshot();
    if (initialSnapshot.state === "granted" && initialSnapshot.epoch) {
      initialGrantedEpoch = initialSnapshot.epoch;
      VARIANT_KEYS.forEach((storageKey) => {
        const seenKey = `__liaisonVariantEpochSeen_${storageKey}`;
        if (!window[seenKey]) window[seenKey] = initialSnapshot.epoch;
      });
    }
  }
  initCookieControls();
  initScrollToButtons();
  initFaqAccordion();
  initProPersonaSwitcher();
  initHomePricingToggle();
  if (consentSnapshot().state === "declined") {
    // Declined load clears stored carriers whole and suppresses
    // this load, so a same-load re-grant cannot resurrect the
    // query in senders or links.
    clearContinuityStorage();
  }
  captureAttribution();
  hydrateSessionButtons();
  hydrateAppLinks();
  initPricingSectionTracking();
  initDemoTracking();
  initLandingIdentityHandoff();
  initCtaTracking();
  initCrossTabConsentWatch();
})();
