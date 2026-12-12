(() => {
  const POSTHOG_API_KEY = "phc_KNoq3BA46Ao69GOxt6Y448otMgNgwVTcx7HkCwBDSjA";
  const POSTHOG_HOST = "https://us.i.posthog.com";
  const CONSENT_KEY = "liaison_cookie_consent";
  const DISTINCT_ID_KEY = "liaison_posthog_distinct_id";
  const DISTINCT_ID_EPOCH_KEY = "liaison_posthog_distinct_id_epoch";
  const QUARTILES = [25, 50, 75, 100];
  const SESSION_KEY = "liaison_posthog_session";
  const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
  const VITALS_MAX_VALUE_MS = 15 * 60 * 1000;
  const VITALS_FLUSH_MS = 5000;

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
    const values = readCookieValues(CONSENT_KEY);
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

  function hasContinuityConsent() {
    return readConsent()?.continuity === true;
  }

  function consentSnapshot() {
    const consent = readConsent();
    if (!consent) return { state: "absent", epoch: null };
    const epoch =
      typeof consent.consentEpoch === "string" && consent.consentEpoch
        ? consent.consentEpoch
        : typeof consent.updatedAt === "string" && consent.updatedAt
          ? consent.updatedAt
          : null;
    return { state: consent.continuity === true ? "granted" : "declined", epoch };
  }

  function safeRemove(key) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage failures.
    }
  }

  function clearIdentityStorage(resetEphemeral = false) {
    if (resetEphemeral) {
      ephemeralId = null;
      ephemeralSessionMemory = null;
    }
    [
      DISTINCT_ID_KEY,
      DISTINCT_ID_EPOCH_KEY,
      "liaison_posthog_distinct_record",
      "liaison_exp2_variant",
      "liaison_exp2_variant_epoch",
      "liaison_hero_variant",
      "liaison_hero_variant_epoch",
    ].forEach(safeRemove);
    delete window.__heroVariant;
    delete window.__exp2Variant;
    clearStoredSessionRecord();
  }

  function randomId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }

    // Pure random fallback, round 12: no timestamp grouping.
    const chunk = () =>
      Math.floor(Math.random() * 0x100000000)
        .toString(16)
        .padStart(8, "0");
    return `id-${chunk()}${chunk()}`;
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
    /^lr_landing_(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|id-(?:\d+-[a-z0-9]{6,20}|[0-9a-f]{16}))$/i;

  let ephemeralId = null;

  function distinctId(consenting = hasContinuityConsent()) {
    if (consenting) {
      const snapshot = consentSnapshot();
      let stored = safeGet(DISTINCT_ID_KEY);
      // Epoch binding: an id minted under an older consent decision,
      // or a legacy plain id with no epoch record, is never reused
      // after decline and re-grant. A fresh id starts the new epoch.
      let recordAgrees = true;
      const recordRaw = safeGet("liaison_posthog_distinct_record");
      if (recordRaw) {
        try {
          const record = JSON.parse(recordRaw);
          recordAgrees =
            record.id === stored && record.epoch === snapshot.epoch;
        } catch {
          recordAgrees = false;
        }
      }
      if (
        stored &&
        LANDING_DISTINCT_ID_PATTERN.test(stored) &&
        snapshot.epoch &&
        recordAgrees &&
        recordRaw &&
        !safeGet(DISTINCT_ID_EPOCH_KEY)
      ) {
        // Single-copy adopt: agreeing record proves epoch binding.
        safeSet(DISTINCT_ID_EPOCH_KEY, snapshot.epoch);
      }
      if (
        !stored ||
        !LANDING_DISTINCT_ID_PATTERN.test(stored) ||
        !snapshot.epoch ||
        safeGet(DISTINCT_ID_EPOCH_KEY) !== snapshot.epoch ||
        !recordAgrees
      ) {
        stored = `lr_landing_${randomId()}`;
        safeSet(DISTINCT_ID_KEY, stored);
        if (snapshot.epoch) {
          safeSet(DISTINCT_ID_EPOCH_KEY, snapshot.epoch);
          safeSet(
            "liaison_posthog_distinct_record",
            JSON.stringify({ id: stored, epoch: snapshot.epoch }),
          );
        }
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
    const snapshot = consentSnapshot();
    const storedRecord = readSessionRecord();
    // Session copies must agree: divergence between sessionStorage
    // and memory mints a fresh session instead of trusting either.
    const stored =
      storedRecord && sessionMemory && storedRecord.id !== sessionMemory.id
        ? null
        : storedRecord || sessionMemory;
    if (
      stored &&
      stored.consent_epoch === snapshot.epoch &&
      UUID_V7_PATTERN.test(stored.id || "") &&
      now - (stored.lastSeen || 0) < SESSION_TIMEOUT_MS
    ) {
      const record = { id: stored.id, lastSeen: now, consent_epoch: snapshot.epoch };
      writeSessionRecord(record);
      return record.id;
    }
    const record = { id: uuidv7(), lastSeen: now, consent_epoch: snapshot.epoch };
    writeSessionRecord(record);
    return record.id;
  }

  function pagePath() {
    return scrubPathSegments(window.location.pathname || "/");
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
      return scrubPathSegments(
        new URL(decodeRepeatedly(value), window.location.origin).pathname,
      );
    } catch {
      return scrubPathSegments(
        scrubFreeTextAttribution(String(value).split(/[?#]/)[0]),
      );
    }
  }

  // Allowlist payload boundary, same contract as site.js: unknown
  // keys, consent_epoch, distinct or session identifiers, click
  // ids, transport ids, and prefill free text never ride.
  // Attribution keys ride only under granted consent not cleared
  // this load. URL-like strings strip query and fragment when
  // non-consenting, and strip functional carriers, click ids,
  // epochs, and transport ids when granted.
  const POSTHOG_EVENT_ALLOWLIST = new Set([
    "action", "cta_surface", "cta_label", "billing_interval",
    "destination_path", "session_state", "context", "scenario_id",
    "scenario_surface", "prefill_intent", "prefill_tone",
    "has_custom_text", "surface", "persona_slug", "persona_name", "method",
    "tone_of_voice",
    "hero_variant", "exp2_variant",
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "document_referrer", "ref_id", "referring_domain",
    "page_path", "page_type", "consent_continuity", "landing_source",
    "scroll_depth_percent", "max_scroll_percent", "time_on_page_ms",
    "scroll_quartile", "time_on_page_seconds",
    "$prev_pageview_pathname", "$prev_pageview_duration",
    "$prev_pageview_last_scroll", "$prev_pageview_last_scroll_percentage",
    "$prev_pageview_max_scroll", "$prev_pageview_max_scroll_percentage",
    "$prev_pageview_last_content", "$prev_pageview_last_content_percentage",
    "$prev_pageview_max_content", "$prev_pageview_max_content_percentage",
    "pricing_reached", "cta_position",
  ]);
  const POSTHOG_ATTRIBUTION_KEYS = new Set([
    "utm_source", "utm_medium", "utm_campaign", "utm_term",
    "utm_content", "document_referrer", "ref_id", "scenario_id",
    "scenario_surface", "context", "prefill_intent", "prefill_tone",
    "tone_of_voice",
    "hero_variant", "exp2_variant", "billing_interval", "referring_domain",
  ]);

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

  function referrerOriginOnly(value) {
    try {
      const trimmed = String(value).trim();
      // Bare hostname and trailing-dot forms normalize to the
      // bare https origin, round 12, parity with site.js. A
      // relative path is not a referrer and drops.
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) &&
          !/^[a-z0-9-]+(\.[a-z0-9-]+)+\.?([/?#].*)?$/i.test(trimmed)) {
        return null;
      }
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

  function sanitiseProps(props, consenting = hasContinuityConsent()) {
    try {
      return sanitisePropsInner(props, consenting);
    } catch {
      return {};
    }
  }
  function sanitisePropsInner(props, consenting = hasContinuityConsent()) {
    const clean = {};
    const snapshot = consentSnapshot();
    const carrierEpoch = props && typeof props.consent_epoch === "string"
      ? props.consent_epoch
      : props && typeof props.consentEpoch === "string"
        ? props.consentEpoch
        : null;
    const epochMismatch = Boolean(
      carrierEpoch && (!consenting || carrierEpoch !== snapshot.epoch),
    );
    Object.entries(props || {}).forEach(([key, value]) => {
      const isVitals =
        key.startsWith("$web_vitals_") &&
        (key.endsWith("_event") || key.endsWith("_value"));
      if (!POSTHOG_EVENT_ALLOWLIST.has(key) && !isVitals) return;
      // Stable join keys strip for a decliner, round 12:
      // previous-pageview and persona values join decliner
      // events to each other and to an assignment.
      if (snapshot.state === "declined" &&
          (key.startsWith("$prev_pageview_") ||
           key === "persona_slug" || key === "persona_name")) {
        return;
      }
      // Renamed bare values: every allowlisted string is checked
      // against the tombstone under every field name, matching
      // site.js, so a cleared value renamed into any allowlisted
      // key strips in both senders.
      if (!isMethodEnumValue(key, value) &&
          (typeof value === "string" && value ||
          typeof value === "number") && isTombstonedAnyField(value)) return;
      if (POSTHOG_ATTRIBUTION_KEYS.has(key)) {
        if (!consenting || epochMismatch) return;
        if (typeof value === "string" && value && isTombstonedField(key, value)) return;
        if (key === "hero_variant" || key === "exp2_variant") {
          const variantKey = key === "hero_variant"
            ? "liaison_hero_variant"
            : "liaison_exp2_variant";
          const windowVariant = key === "hero_variant"
            ? window.__heroVariant
            : window.__exp2Variant;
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
          /^(?:https?:\/\/|\/)/.test(decoded.trim()) ||
          decoded.includes("://") || decoded.includes("#");
        if (key.includes("path") || key.includes("url") || key === "href" ||
            key === "destination_path" || urlLike) {
          clean[key] = stripUrl(decoded);
        } else if (key === "cta_label") {
          clean[key] = scrubFreeTextAttribution(value).trim().slice(0, 80);
        } else if (POSTHOG_ATTRIBUTION_KEYS.has(key)) {
          clean[key] = canonicalSenderValue(value);
        } else {
          clean[key] = scrubFreeTextAttribution(value);
        }
      } else if (typeof value === "number" || typeof value === "boolean") {
        clean[key] = value;
      } else if (
        key.startsWith("$web_vitals_") &&
        key.endsWith("_event") &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        // Vitals event objects are allowlisted by shape: name and
        // numeric fields only, no URL or attribution strings.
        const vitals = {};
        Object.entries(value).forEach(([vKey, vValue]) => {
          if (typeof vValue === "number" || typeof vValue === "boolean") {
            vitals[vKey] = vValue;
          } else if (
            (vKey === "name" || vKey === "rating" || vKey === "navigationType") &&
            typeof vValue === "string"
          ) {
            vitals[vKey] = vValue.slice(0, 40);
          }
        });
        clean[key] = vitals;
      }
    });
    return clean;
  }

  // Round 6: declined or absent consent never reads the stored
  // variant keys (liaison_exp2_variant, liaison_hero_variant) and
  // attaches no variant to any event. A stored variant is continuity
  // state from an earlier granted visit; reading it for a decliner
  // would join their ephemeral events to that experiment assignment.
  // Granted consent may read and attach both variants as before.
  const variantEpochSeen = {};
  const variantStale = {};
  // Seen-epoch and initial granted epoch initialize at load,
  // before any capture: a frozen or BFCache tab that misses an
  // intermediate decline sees the epoch change on thaw and the
  // stale variant and no-epoch query reject instead of rebinding.
  let initialGrantedEpoch = null;
  {
    const initialSnapshot = consentSnapshot();
    if (initialSnapshot.state === "granted" && initialSnapshot.epoch) {
      initialGrantedEpoch = initialSnapshot.epoch;
      variantEpochSeen.exp2 = initialSnapshot.epoch;
      variantEpochSeen.hero = initialSnapshot.epoch;
    }
  }
  function epochChangedSinceLoad(snapshot) {
    return Boolean(
      initialGrantedEpoch && snapshot.epoch !== initialGrantedEpoch,
    );
  }
  function variantIsStale(name, snapshot) {
    if (window.__liaisonAttributionClearedThisLoad === true) {
      variantStale[name] = true;
    }
    if (snapshot.epoch) {
      if (!variantEpochSeen[name]) variantEpochSeen[name] = snapshot.epoch;
      if (variantEpochSeen[name] !== snapshot.epoch) {
        variantStale[name] = true;
      }
    }
    return Boolean(variantStale[name]);
  }
  function exp2Variant(consenting = hasContinuityConsent()) {
    if (!consenting) {
      return null;
    }
    if (variantIsStale("exp2", consentSnapshot())) return null;
    const fromWindow =
      typeof window.__exp2Variant === "string" ? window.__exp2Variant : "";
    if (fromWindow === "A" || fromWindow === "B") {
      const snapshot = consentSnapshot();
      const storedVariant = safeGet("liaison_exp2_variant");
      if (
        storedVariant &&
        safeGet("liaison_exp2_variant_epoch") === snapshot.epoch &&
        storedVariant !== fromWindow
      ) {
        // Window and stored copies diverge under one epoch: no
        // variant attaches rather than trusting either copy.
        return null;
      }
      if (snapshot.epoch) {
        safeSet("liaison_exp2_variant", fromWindow);
        safeSet("liaison_exp2_variant_epoch", snapshot.epoch);
      }
      return fromWindow;
    }

    const stored = safeGet("liaison_exp2_variant");
    const snapshot = consentSnapshot();
    if (safeGet("liaison_exp2_variant_epoch") !== snapshot.epoch) return null;
    return stored === "A" || stored === "B" ? stored : null;
  }

  function heroVariant(consenting = hasContinuityConsent()) {
    if (!consenting) {
      return null;
    }
    if (variantIsStale("hero", consentSnapshot())) return null;
    const fromWindow =
      typeof window.__heroVariant === "string" ? window.__heroVariant : "";
    if (fromWindow === "A" || fromWindow === "B") {
      const snapshot = consentSnapshot();
      const storedVariant = safeGet("liaison_hero_variant");
      if (
        storedVariant &&
        safeGet("liaison_hero_variant_epoch") === snapshot.epoch &&
        storedVariant !== fromWindow
      ) {
        // Window and stored copies diverge under one epoch: no
        // variant attaches rather than trusting either copy.
        return null;
      }
      if (snapshot.epoch) {
        safeSet("liaison_hero_variant", fromWindow);
        safeSet("liaison_hero_variant_epoch", snapshot.epoch);
      }
      return fromWindow;
    }

    const stored = safeGet("liaison_hero_variant");
    const snapshot = consentSnapshot();
    if (safeGet("liaison_hero_variant_epoch") !== snapshot.epoch) return null;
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
      return `${url.origin}${scrubPathSegments(url.pathname)}`;
    } catch {
      return String(value).split(/[?#]/)[0] || undefined;
    }
  }

  // Sender tombstone gate, identical field hash construction to
  // site.js and the app: a same-load decline then re-grant, a
  // cross-tab decline, or an epoch-mismatched query never
  // resurrects query attribution in $current_url, $referrer, or
  // $utm_* properties.
  const hashCanonicalMemo = new Map();
  function hashCanonical(canonicalInput, salt, rounds = 64) {
    // Bounded hash input, round 12, parity with the app.
    const canonical = canonicalInput.length > 4096
      ? `${canonicalInput.slice(0, 4096)}:len:${canonicalInput.length}`
      : canonicalInput;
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

  // Case-fold canonical, round 11, parity with site.js.
  function canonicalFieldHash(key, value) {
    return hashCanonical(`${key}=${String(value).toLowerCase()}`, "canonical-v3");
  }
  function legacyExactFieldHash(key, value) {
    return hashCanonical(`${key}=${value}`, "canonical-v3");
  }
  // Field-agnostic any-hash, round 13 perf, parity with
  // site.js and the app: one fast 8-round hash per candidate
  // instead of one 64-round hash per candidate and field.
  // anyComplete only when the any set covers every field
  // hash and salted entry; legacy records keep the field loop.
  function anyFieldHash(value) {
    return hashCanonical(
      `__any__=${String(value).toLowerCase()}`,
      "canonical-any-v1",
      8,
    );
  }
  function isEntryFresh(at) {
    return typeof at === "number" && at > 0 &&
      Date.now() - Math.min(at, Date.now()) <= 30 * 86400000;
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

  let tombstoneCacheSignature = null;
  let tombstoneCacheValue = null;
  function readTombstone() {
    const raws = [
      typeof window.__liaisonTombstoneOverlay === "string"
        ? window.__liaisonTombstoneOverlay
        : null,
      safeGet("liaison_attribution_cleared"),
      ...readCookieValues("liaison_attribution_cleared")];
    const signature = raws.join("\u0001");
    if (tombstoneCacheValue && signature === tombstoneCacheSignature) {
      return tombstoneCacheValue;
    }
    const merged = {
      entries: [], fieldHashes: {}, anyHashes: [], anyComplete: false,
    };
    const copies = [];
    const seen = new Set();
    const clampAt = (at, fallback) => {
      if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return fallback;
      return Math.min(at, Date.now());
    };
    const fresh = (at) => Date.now() - at <= 30 * 86400000;
    const pushHash = (key, hash, at) => {
      if (typeof hash !== "string" || !hash || !fresh(at)) return;
      if (!merged.fieldHashes[key]) merged.fieldHashes[key] = [];
      const existing = merged.fieldHashes[key].find((entry) => entry.hash === hash);
      if (existing) {
        existing.at = Math.min(existing.at, at);
        return;
      }
      // Per-field cap: a junk shadow cookie cannot starve later
      // fields, and the local copy merges first.
      if (merged.fieldHashes[key].length < 64) {
        merged.fieldHashes[key].push({ hash, at });
      }
    };
    raws.forEach((raw) => {
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.entries)) {
          parsed.entries.slice(0, 64).forEach((entry) => {
            const at = clampAt(entry?.at, 0);
            if (
              entry && typeof entry.salt === "string" &&
              entry.fields && typeof entry.fields === "object" &&
              at > 0 && fresh(at)
            ) {
              const key = JSON.stringify(entry.fields);
              if (!seen.has(key)) {
                seen.add(key);
                merged.entries.push({ ...entry, at });
              }
            }
          });
        }
        const copyAnyHashes = [];
        if (Array.isArray(parsed?.anyHashEntries)) {
          parsed.anyHashEntries.slice(0, 4096).forEach((entry) => {
            if (!entry || typeof entry.h !== "string" || !entry.h ||
                entry.h.length > 64) return;
            const at = clampAt(entry.at, 0);
            if (!fresh(at)) return;
            const existing = copyAnyHashes.find(
              (candidate) => candidate.hash === entry.h);
            if (existing) {
              existing.at = Math.min(existing.at, at);
            } else if (copyAnyHashes.length < 1024) {
              copyAnyHashes.push({ hash: entry.h, at });
            }
          });
        }
        copyAnyHashes.forEach((entry) => {
          const existing = merged.anyHashes.find(
            (candidate) => candidate.hash === entry.hash);
          if (existing) {
            existing.at = Math.min(existing.at, entry.at);
          } else if (merged.anyHashes.length < 1024) {
            merged.anyHashes.push({ ...entry });
          }
        });
        copies.push({
          anyHashes: copyAnyHashes,
          anyComplete: parsed?.anyComplete === true,
          fieldHashCount: Array.isArray(parsed?.fieldHashEntries)
            ? parsed.fieldHashEntries.length : null,
        });
        if (Array.isArray(parsed?.fieldHashEntries)) {
          parsed.fieldHashEntries.slice(0, 4096).forEach((entry) => {
            if (entry && typeof entry.k === "string" && entry.k) {
              pushHash(entry.k, entry.h, clampAt(entry.at, 0));
            }
          });
        } else if (parsed?.fieldHashes && typeof parsed.fieldHashes === "object") {
          const globalAt = clampAt(parsed.at, Date.now());
          Object.entries(parsed.fieldHashes).forEach(([key, list]) => {
            if (!Array.isArray(list)) return;
            list.forEach((hash) => pushHash(key, hash, globalAt));
          });
        }
      } catch {
        // Junk tombstone values authorize nothing.
      }
    });
    merged.anyComplete = merged.entries.length === 0 && copies.some(
      (copy) =>
        copy.anyComplete &&
        copy.anyHashes.length === merged.anyHashes.length &&
        copy.fieldHashCount !== null &&
        copy.fieldHashCount >=
          Object.values(merged.fieldHashes)
            .reduce((sum, list) => sum + list.length, 0),
    );
    tombstoneCacheSignature = signature;
    tombstoneCacheValue = merged;
    return merged;
  }

  function isTombstonedField(key, value) {
    if (!value) return false;
    try {
      return isTombstonedFieldInner(key, value);
    } catch {
      return true;
    }
  }
  function isTombstonedFieldInner(key, value) {
    if (!value) return false;
    const tombstone = readTombstone();
    const canonical = canonicalSenderValue(value);
    const anySet = new Set(
      (tombstone.anyHashes || [])
        .filter((entry) => Date.now() - entry.at <= 30 * 86400000)
        .map((entry) => entry.hash),
    );
    if (anySet.size > 0 &&
        senderTombstoneCandidates(canonical).some((form) =>
          anySet.has(anyFieldHash(form)))) {
      return true;
    }
    // Capture parity, round 12: normalized candidate forms
    // check under the field itself, salted entries
    // unconditionally, referrer forms normalized.
    const hit = (field, candidate) =>
      senderTombstoneCandidates(candidate).some((form) => {
        const canonicalValue = field === "document_referrer"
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
        const hash = canonicalFieldHash(field, canonicalValue);
        const legacyHash =
          canonicalValue === canonicalValue.toLowerCase()
            ? hash
            : legacyExactFieldHash(field, canonicalValue);
        return Boolean(
          tombstone.fieldHashes[field]?.some(
            (entry) => (entry.hash === hash || entry.hash === legacyHash) &&
              Date.now() - entry.at <= 30 * 86400000,
          ) ||
          tombstone.entries.some((entry) =>
            Boolean(entry.fields[field]) &&
            (saltedFieldHashHit(entry, field, form) ||
             saltedFieldHashHit(entry, field, canonicalValue))) ||
          (field === "referring_domain" &&
            tombstone.entries.some((entry) =>
              Boolean(entry.fields.document_referrer) &&
              (saltedFieldHashHit(
                entry, "document_referrer",
                `https://${canonicalValue}`) ||
               saltedFieldHashHit(
                 entry, "document_referrer", canonicalValue)))),
        );
      });
    if (key === "scenario_context") {
      const parts = canonical.split("|").map((part) => part.trim()).filter(Boolean);
      return hit("scenario_context", canonical) ||
        [canonical, ...parts].some((candidate) =>
        ["prefill_context", "prefill_intent",
          "prefill_tone", "prefill_message", "context"].some(
          (field) => hit(field, candidate),
        ));
    }
    if (key === "referring_domain" || key === "document_referrer") {
      const origin = referrerOriginOnly(canonical);
      const host = origin
        ? new URL(origin).hostname
        : canonical.replace(/^https?:\/\//, "").split("/")[0];
      return hit("referring_domain", host) ||
        (origin ? hit("document_referrer", origin) : false) ||
        hit("document_referrer", canonical);
    }
    if (key === "context") {
      return hit("context", canonical) || hit("prefill_context", canonical);
    }
    if (key === "tone_of_voice") {
      return hit("tone_of_voice", canonical) || hit("prefill_tone", canonical);
    }
    return hit(key, canonical);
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
  // Sender tombstone candidates, round 10, parity with site.js:
  // bare, renamed, glued, punctuated, camel-joined,
  // separator-joined, numeric, and bounded-substring forms check
  // under every field name that actually holds hashes.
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
  function queryAttributionState() {
    const params = new URLSearchParams(window.location.search);
    const snapshot = consentSnapshot();
    const clearedThisLoad =
      window.__liaisonAttributionClearedThisLoad === true;
    const carrierEpoch = params.get("consent_epoch");
    const epochMismatch = Boolean(
      carrierEpoch && carrierEpoch !== snapshot.epoch,
    );
    const attributionKeys = [
      "utm_source", "utm_medium", "utm_campaign", "utm_term",
      "utm_content", "document_referrer", "ref_id", "scenario_id",
      "scenario_surface",
    ];
    const hasQueryAttribution = attributionKeys.some((key) => params.get(key));
    const tombstoned = attributionKeys.some((key) =>
      isTombstonedField(key, params.get(key)));
    const epochChanged = epochChangedSinceLoad(snapshot);
    return {
      params,
      snapshot,
      clearedThisLoad: clearedThisLoad || epochChanged,
      epochMismatch: epochMismatch || epochChanged,
      hasQueryAttribution,
      tombstoned,
      queryAllowed:
        snapshot.state === "granted" && Boolean(snapshot.epoch) &&
        !clearedThisLoad && !epochMismatch && !epochChanged,
    };
  }

  function currentUtm() {
    const state = queryAttributionState();
    if (!state.queryAllowed) return {};
    const out = {};
    ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"].forEach((key) => {
      const value = state.params.get(key);
      if (value && !isTombstonedField(key, value)) {
        out["$" + key] = value;
      }
    });
    return out;
  }

  function capture(eventName, props = {}, options = {}) {
    try {
      // Event-name tombstone gate, parity with site.js.
      if (typeof eventName !== "string" || !eventName ||
          isTombstonedAnyField(eventName)) return;
      const state = queryAttributionState();
      const consenting = state.queryAllowed;
      const variant = exp2Variant(consenting);
      const activeHeroVariant = heroVariant(consenting);
      const cleanProps = sanitiseProps(props, consenting);
      if (state.snapshot.state === "declined" || state.clearedThisLoad) {
        clearIdentityStorage();
      }
      if (!consenting || !variant) delete cleanProps.exp2_variant;
      if (!consenting || !activeHeroVariant) delete cleanProps.hero_variant;
      // Referrer is origin only, granted included; opaque origins
      // drop. Current URL keeps allowed attribution query only
      // when granted, epoch matched, not cleared, and not
      // tombstoned; functional, click, transport, and epoch
      // params always strip.
      const referrerOriginRaw = document.referrer
        ? referrerOriginOnly(document.referrer)
        : null;
      const referrerOrigin =
        referrerOriginRaw &&
        !isTombstonedField("document_referrer", referrerOriginRaw)
          ? referrerOriginRaw
          : null;
      // Decliner referrer drop: a declined or cleared load sends
      // no referrer at all, origin included. Absent consent keeps
      // the origin-only referrer; granted keeps origin only too.
      const declinerLoad =
        state.snapshot.state === "declined" || state.clearedThisLoad;
      const referrerValue = declinerLoad
        ? undefined
        : referrerOrigin || undefined;
      const currentUrlValue = (() => {
        try {
          const url = new URL(window.location.href);
          if (!consenting || state.epochMismatch || state.clearedThisLoad) {
            return `${url.origin}${scrubPathSegments(url.pathname)}`;
          }
          // Allowlist only: unknown params, email, ref, token,
          // custom click ids, functional carriers, ref_id, and
          // epochs strip from $current_url.
          const keep = [];
          url.searchParams.forEach((paramValue, paramKey) => {
            if (
              ["utm_source", "utm_medium", "utm_campaign", "utm_term",
                "utm_content", "scenario_id", "scenario_surface"].includes(paramKey) &&
              !isTombstonedField(paramKey, paramValue)
            ) {
              keep.push([paramKey, canonicalSenderValue(paramValue)]);
            }
          });
          const query = keep.length > 0
            ? `?${new URLSearchParams(keep).toString()}`
            : "";
          return `${url.origin}${scrubPathSegments(url.pathname)}${query}`;
        } catch {
          return stripQueryAndFragment(window.location.href);
        }
      })();
      const payload = {
        api_key: POSTHOG_API_KEY,
        event: eventName,
        // Decliner ephemeral join drop: a declined or cleared
        // load mints a fresh distinct id per event, never the
        // load-scoped ephemeral id, so decliner events cannot
        // join to each other. Absent consent keeps the ephemeral
        // load id; granted keeps the stored landing id.
        distinct_id: declinerLoad ? randomId() : distinctId(consenting),
        properties: {
          ...cleanProps,
          ...(consenting ? currentUtm() : {}),
          $referrer: referrerValue,
          $referring_domain: consenting && !declinerLoad && referrerOrigin
            ? new URL(referrerOrigin).hostname
            : undefined,
          // Decliner session_id drop: a declined or cleared load
          // sends no session identifier at all, ephemeral or
          // stored, so decliner events cannot join by session.
          $session_id:
            state.snapshot.state === "declined" || state.clearedThisLoad
              ? undefined
              : sessionId(consenting),
          page_path: pagePath(),
          page_type: pageType(pagePath()),
          $current_url: currentUrlValue,
          $process_person_profile: false,
          consent_continuity: consenting,
          landing_source: "landing_site",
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

  window.__liaisonClearLandingIdentity = () => {
    window.__liaisonAttributionClearedThisLoad = true;
    clearIdentityStorage(true);
  };

  window.liaisonPostHogCapture = capture;

  capture("$pageview", {});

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
