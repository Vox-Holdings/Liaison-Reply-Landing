# Variant experiment launch record: calm_test_2026_12

Status: pre-traffic. No posting and no traffic are authorized by
this record. Design codes approved by Brandon: 1A 2B 3A 4B 5A 6B
(X matched split primary, 868 per arm floor subject to re-powering
mapping, fixed horizon, 50 percent minimum worthwhile lift, keep A
on inconclusive, 8 week cap).

## Frozen UTM schema

Every test link, both arms, exactly:

- `utm_source=x`
- `utm_medium=organic`
- `utm_campaign=calm_test_2026_12`
- `utm_content=arm_a` on the homepage link, `arm_b` on the /calm/ link
- `utm_term=post_<post_id>__block_<block_id>`

Post id and block id are lowercase letters, digits, hyphen, and
underscore. Post id is unique per post. Block id is shared by the
matched A and B posts in one block. Example pair, block b01:

- Arm A: `https://liaisonreply.com/?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_a&utm_term=post_p001__block_b01`
- Arm B: `https://liaisonreply.com/calm/?utm_source=x&utm_medium=organic&utm_campaign=calm_test_2026_12&utm_content=arm_b&utm_term=post_p002__block_b01`

Changing any UTM value after smoke excludes smoke from the stage 2
total under the design inclusion rule. Freeze stands before smoke.

## Denominator event

`test_landing_viewed` fires once per page load, only for a
consenting visitor on a qualifying test link landing on the
matching arm page (arm A homepage, arm B /calm/). Prior-consent
arrivals fire it at sender load. Fresh accepters fire it in
`applyCookieConsent` after Accept, under the same stored
`lr_landing_` id as the accept event and the app transport cookie.
Decline fires no denominator event and stores no arm identity.
Mismatch, organic, direct, and stripped-UTM arrivals fire none.

Consenting qualifying events carry `experiment_arm` (`a` or `b`),
`experiment_post_id`, and `experiment_block_id`, parsed from the
frozen UTM schema. Stale `exp2_variant` and `hero_variant` are
suppressed, unread, on every test-campaign event on both arms.

Cohort arm is assigned only by the earliest qualifying denominator
event. Signup and generation event properties never assign or
reassign arm. Later opposite-arm exposure sets a contamination
flag, never a second row.

## Consent and pre-consent senders

Banner copy is unchanged and identical on both arms, with equal
Decline and Accept. Decline stores nothing except the necessary
consent cookie.

Pre-consent and declined senders on the two arm pages:

- PostHog: only a stripped ephemeral `$pageview` page count and
  the stripped decline decision count fire. No UTMs, variant,
  experiment identity, referrer, or stored identity rides them.
  Session, scroll, vitals, pageleave, CTA, and pricing events are
  suppressed until consent is granted.
- GA and GTM: the GTM script itself loads only after continuity
  consent is granted (prior consent, or Accept in the banner).
  `trackLandingEvent` sends no GA event without consent. The
  noscript GTM iframe is removed from both arm pages.
- Clarity: loads only after consent is granted, as before.

This matches the banner promise in code rather than by wording
amendment: nothing connects, and the only pre-consent records are
anonymous per-page counts with no ID stored, as the cookie
settings summary already states. Other landing pages keep their
existing consent-denied behaviour and are outside the experiment
population; aligning them is a separate batch.

## Consent rate honesty

Consent rate by arm is not measurable under current decline
handling, and must not be reported as if it were. Decline events
carry page path only, with no UTMs and no arm identity, by design.
Accept events can be filtered to test links; decline events
cannot. Accept divided by accept plus decline by path mixes test
arrivals with organic and mismatch arrivals, heavily on the
homepage arm, and is not an arm consent rate. Banner-shown rate is
also not measurable, because visitors who ignore the banner emit
no decision. The primary result is conditional on consent and
must be labelled so. An aggregate arm-tagged banner counter would
need separate privacy approval and copy review; none is built here.

## Frozen query

Person key is `person_id` after app-side merge of the landing id.
Placeholders that must be verified against live app event
semantics and frozen before traffic, not after seeing results:
`generation_success` (success-qualified generation),
`generation_after_signup` (order evidence at equal timestamps),
exclusion flags (`is_internal`, `is_test`, `is_bot`,
`existing_account`), and `consent_withdrawn`. If the app emits
different names, update this record and the synthetic pack before
smoke, never mid-test.

```sql
WITH denom_all AS (
  SELECT
    person_id,
    timestamp AS exposure_ts,
    properties.experiment_arm AS arm,
    properties.experiment_post_id AS post_id,
    properties.experiment_block_id AS block_id,
    coalesce(properties.is_internal, false)
      OR coalesce(properties.is_test, false)
      OR coalesce(properties.is_bot, false) AS excluded_flag
  FROM events
  WHERE event = 'test_landing_viewed'
    AND properties.consent_continuity = true
    AND properties.$utm_source = 'x'
    AND properties.$utm_medium = 'organic'
    AND properties.$utm_campaign = 'calm_test_2026_12'
    AND (
      (properties.experiment_arm = 'a'
        AND properties.$utm_content = 'arm_a'
        AND properties.page_path IN ('/', '/index.html'))
      OR (properties.experiment_arm = 'b'
        AND properties.$utm_content = 'arm_b'
        AND properties.page_path IN ('/calm/', '/calm/index.html'))
    )
),
earliest AS (
  -- Count once: earliest qualifying exposure ever decides, so a
  -- pre-enrollment exposure cannot re-enter through a later event.
  SELECT
    person_id,
    min(exposure_ts) AS exposure_ts
  FROM denom_all
  GROUP BY person_id
),
cohort AS (
  SELECT
    d.person_id,
    d.exposure_ts,
    d.arm,
    d.post_id,
    d.block_id,
    d.excluded_flag,
    (SELECT count(DISTINCT d2.arm) FROM denom_all d2
      WHERE d2.person_id = d.person_id
        AND d2.exposure_ts = d.exposure_ts) > 1 AS tie_ineligible,
    EXISTS (
      SELECT 1 FROM denom_all d3
      WHERE d3.person_id = d.person_id AND d3.arm != d.arm
    ) AS contamination
  FROM denom_all d
  JOIN earliest e
    ON e.person_id = d.person_id AND e.exposure_ts = d.exposure_ts
  WHERE d.exposure_ts >= {enrollment_start}
    AND d.exposure_ts < {enrollment_end}
),
matured AS (
  SELECT *
  FROM cohort
  WHERE NOT tie_ineligible
    AND NOT excluded_flag
    AND exposure_ts + INTERVAL 7 DAY <= {analysis_ts}
),
with_signup AS (
  SELECT
    m.*,
    -- First signup inside the window, never a global minimum.
    (SELECT min(timestamp) FROM events s
      WHERE s.person_id = m.person_id
        AND s.event = 'user_signed_up'
        AND s.timestamp >= m.exposure_ts
        AND s.timestamp <= m.exposure_ts + INTERVAL 7 DAY
    ) AS signup_ts,
    EXISTS (
      SELECT 1 FROM events s
      WHERE s.person_id = m.person_id
        AND s.event = 'user_signed_up'
        AND coalesce(s.properties.existing_account, false)
        AND s.timestamp <= m.exposure_ts + INTERVAL 7 DAY
    ) AS existing_account,
    EXISTS (
      SELECT 1 FROM events w
      WHERE w.person_id = m.person_id
        AND w.event = 'consent_withdrawn'
        AND w.timestamp >= m.exposure_ts
        AND w.timestamp <= m.exposure_ts + INTERVAL 7 DAY
    ) AS withdrawn
  FROM matured m
),
scored AS (
  SELECT
    *,
    signup_ts IS NOT NULL
      AND EXISTS (
        -- First success-qualified generation after signup. A
        -- pre-signup generation never blocks it. Equal timestamps
        -- need explicit order evidence.
        SELECT 1 FROM events g
        WHERE g.person_id = with_signup.person_id
          AND g.event = 'generation_requested'
          AND coalesce(g.properties.generation_success, false)
          AND g.timestamp <= exposure_ts + INTERVAL 7 DAY
          AND (
            g.timestamp > signup_ts
            OR (g.timestamp = signup_ts
              AND coalesce(g.properties.generation_after_signup, false))
          )
      ) AS success,
    signup_ts IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM events g
        WHERE g.person_id = with_signup.person_id
          AND g.event = 'generation_requested'
          AND coalesce(g.properties.generation_success, false)
          AND g.timestamp = signup_ts
          AND NOT coalesce(g.properties.generation_after_signup, false)
      ) AS equal_ts_no_order
  FROM with_signup
  WHERE NOT existing_account
    AND NOT (withdrawn AND signup_ts IS NULL)
)
SELECT
  arm,
  count() AS denominator,
  countIf(success) AS successes,
  countIf(contamination) AS contaminated,
  countIf(equal_ts_no_order AND NOT success) AS equal_ts_tally
FROM scored
GROUP BY arm
```

Post and block reads run the same `scored` cohort grouped by
`arm, block_id, post_id`: share cap is post denominator divided by
arm denominator (20 percent smoke, 10 percent at the stage 2
decision), block rates feed the cluster sensitivity, and platform
impressions join by post id from `utm_term` for per-impression
secondaries. Data-quality tallies (mismatch, stripped UTMs, tie,
immature, pre-enrollment, exclusions, withdrawal) are reported
beside every look, computed as in the synthetic pack.

## Synthetic pack

`tests/variant-experiment-synthetic.test.js` is the reproducible
pack: 30 labelled persons covering fresh and prior consent,
decline, decline then accept, cross-exposure both ways, mismatch,
organic, direct, immature, late generation, merged identity, tie,
generation before signup, equal timestamps with and without order
evidence, existing account, internal, bot, withdrawal, stripped
UTMs, pricing-first entry, duplicate signup and generation,
pre-enrollment re-entry, and failed then successful generation.
It runs in CI. It proves query logic, not the live pipeline.

## Still owed before traffic

1. Scripted profiles in PostHog project 321516: one merged person
   holds denominator, signup, and generation events, on email and
   Google OAuth paths.
2. App event semantics for the placeholder properties above.
3. Audit blockers outside this batch (category label, price and
   free scope presentation, proof disclosure placement, headline
   claims call) and the design section 11 checklist sign-off.
4. Sustainable posts per week and per-impression data source
   confirmed in this record.
