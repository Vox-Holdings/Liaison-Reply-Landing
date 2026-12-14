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

Accept, then decline, then re-accept, frozen rule: withdrawal
censors that exposure; re-accept creates one new eligible
exposure. Before decline destroys the stored landing identity
and transport cookie, and while consent is still granted,
`applyCookieConsent` emits `consent_withdrawn` under the old
consented `lr_landing_` distinct id, timestamped at withdrawal,
carrying `experiment_arm`, `experiment_post_id`, and
`experiment_block_id` when the current link qualifies or stored
attribution carries a valid experiment identity. Only then are
the consent cookie flipped, storage cleared, and the stripped
decline count fired with no arm identity. A never-consented
decliner emits no `consent_withdrawn` and no arm identity of any
kind; there is no exposure to censor. Decline also resets the
once-per-load denominator flag, so re-accept refires
`test_landing_viewed` under the new stored id, which is the
transportable identity. The cohort query censors the old
exposure when withdrawal lands inside the 7-day window and
before any in-window signup, so one human holds exactly one
cohort row: the censored old episode is never a denominator
failure beside the re-accept row, and a re-accept on the
opposite arm is a new eligible exposure under the new id, not
contamination. Withdrawal at or after an in-window signup does
not censor, and withdrawal after the 7-day window does not
censor a matured failure. Regression tests cover fresh accept
then decline on both arms, the same-load and cross-load
accept, decline, re-accept sequences, decline on a
non-qualifying page carrying stored experiment identity, and
never-consented decline emitting no withdrawal event.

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
consent cookie. Banner copy was not changed in this batch.

Sender state on the two arm pages:

- PostHog: a stripped ephemeral `$pageview` page count fires
  pre-consent, and a stripped decline decision count fires on
  Decline. No UTMs, variant, experiment identity, referrer, or
  stored identity rides them. Session, scroll, vitals, pageleave,
  CTA, and pricing events are suppressed until consent is granted.
  The one decline-time exception is not a pre-consent contact: a
  visitor who previously accepted emits `consent_withdrawn`
  under their old consented distinct id, with experiment identity
  when qualifying, before storage is cleared, as frozen above.
- GA and GTM: the GTM script itself loads only after continuity
  consent is granted (prior consent, or Accept in the banner).
  `trackLandingEvent` sends no GA event without consent. The
  noscript GTM iframe is removed from both arm pages.
- Clarity: loads only after consent is granted, as before.
- Google Fonts: both arm pages preconnect to
  `fonts.googleapis.com` and `fonts.gstatic.com` and load the font
  stylesheet before any consent decision. Google therefore sees
  the visitor IP address and user agent pre-consent and after
  Decline, on every arm page load. Fonts are not consent gated in
  this batch. Deferring them until consent would change first
  paint and invalidate the short-viewport geometry proof, so it
  was documented here instead of shipped blind; gating them needs
  a render re-proof at every proof size.

The design pre-consent requirement (case 26: no PostHog event,
cookie, autocapture, or storage of any kind before Accept, and
nothing stored after Decline, identically on both arms) is NOT met
literally. The stripped pageview count, the stripped decline
count, and the Google Fonts connection all happen without consent.
Earlier wording in this record claiming the requirement was met in
code was wrong and is withdrawn. The cookie settings summary
already discloses anonymous per-page counts with no ID stored, but
that disclosure does not amend the design requirement, and it does
not cover the fonts connection.

Amendment decision needed from Brandon before traffic, one of:

1. Amend the design requirement and the banner promise to allow
   exactly these three pre-consent contacts (stripped page count,
   stripped decline count, Google Fonts), with the disclosure
   updated to name fonts; or
2. Gate all three: suppress the stripped counts and defer Google
   Fonts until consent, then re-run the geometry render proof and
   the pre-consent network inspection; or
3. A hybrid he names (for example gate fonts, keep the counts).

No traffic until he picks. Other landing pages keep their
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

## Draft query (not frozen until scripted profiles pass)

This HogQL is a draft. It encodes the frozen rules on paper; it is
not proven to mirror the synthetic pack, and no claim is made that
it fixes every defect until scripted profiles in PostHog project
321516 run denominator, signup, and generation through one merged
person on email and Google OAuth paths and the query returns the
expected row for each. Syntax status is recorded with the query
below; syntax alone proves nothing about semantics, identity
merge, or placeholder property names.

Syntax status: executed read-only against PostHog project 321516
on 2026-12-14 with the placeholders substituted
(enrollment 2026-12-20 to 2027-01-19, analysis 2027-01-24). It
returned the five output columns and zero rows, as expected before
traffic. The first execution attempt failed, which is why this
step matters: HogQL could not resolve correlated-subquery aliases
and rejected boolean `OR` over JSON property values, so the draft
was rewritten with person-keyed aggregate joins and `= true`
comparisons before it ran. Executed syntax is not proven
semantics; the draft label stands until scripted profiles pass.

Person key is `person_id` after app-side merge of the landing id.
Placeholders that must be verified against live app event
semantics and frozen before traffic, not after seeing results:
`generation_success` (success-qualified generation),
`generation_after_signup` (order evidence at equal timestamps),
exclusion flags (`is_internal`, `is_test`, `is_bot`,
`existing_account`). `consent_withdrawn` is no longer a
placeholder on the landing side: landing code emits that exact
event name on decline after a prior accept, under the old
consented distinct id. If the app emits a withdrawal event under
a different name, align it to `consent_withdrawn` or update this
record, the query, and the synthetic pack before smoke, never
mid-test. If the app emits different names for the remaining
placeholders, same rule.

```sql
WITH denom_all AS (
  SELECT
    person_id,
    timestamp AS exposure_ts,
    properties.experiment_arm AS arm,
    properties.experiment_post_id AS post_id,
    properties.experiment_block_id AS block_id,
    properties.is_internal = true
      OR properties.is_test = true
      OR properties.is_bot = true AS excluded_flag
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
at_earliest AS (
  SELECT
    d.person_id,
    d.exposure_ts,
    d.arm,
    d.post_id,
    d.block_id,
    d.excluded_flag
  FROM denom_all d
  JOIN earliest e
    ON e.person_id = d.person_id AND e.exposure_ts = d.exposure_ts
  WHERE d.exposure_ts >= {enrollment_start}
    AND d.exposure_ts < {enrollment_end}
),
earliest_agg AS (
  SELECT
    person_id,
    count(DISTINCT arm) > 1 AS tie_ineligible,
    countIf(excluded_flag) > 0 AS excluded_flag
  FROM at_earliest
  GROUP BY person_id
),
contamination_agg AS (
  -- Any opposite-arm qualifying exposure ever. Given the cohort
  -- arm is one of the person's arms, more than one distinct arm
  -- is exactly the contamination flag.
  SELECT
    person_id,
    count(DISTINCT arm) > 1 AS contamination
  FROM denom_all
  GROUP BY person_id
),
cohort_ranked AS (
  -- One row per person. Same-arm duplicates at the earliest
  -- timestamp collapse deterministically (post, then block, then
  -- arm), keeping one real post/block pair.
  SELECT
    person_id,
    exposure_ts,
    arm,
    post_id,
    block_id,
    row_number() OVER (
      PARTITION BY person_id
      ORDER BY exposure_ts, post_id, block_id, arm
    ) AS rn
  FROM at_earliest
),
cohort AS (
  SELECT
    r.person_id,
    r.exposure_ts,
    r.arm,
    r.post_id,
    r.block_id,
    a.excluded_flag,
    a.tie_ineligible,
    c.contamination
  FROM cohort_ranked r
  JOIN earliest_agg a ON a.person_id = r.person_id
  JOIN contamination_agg c ON c.person_id = r.person_id
  WHERE r.rn = 1
),
matured AS (
  SELECT *
  FROM cohort
  WHERE NOT tie_ineligible
    AND NOT excluded_flag
    AND exposure_ts + INTERVAL 7 DAY <= {analysis_ts}
),
signup_agg AS (
  -- First signup inside the window, never a global minimum.
  SELECT
    m.person_id,
    min(s.timestamp) AS signup_ts
  FROM matured m
  JOIN events s
    ON s.person_id = m.person_id
    AND s.event = 'user_signed_up'
    AND s.timestamp >= m.exposure_ts
    AND s.timestamp <= m.exposure_ts + INTERVAL 7 DAY
  GROUP BY m.person_id
),
existing_agg AS (
  SELECT
    m.person_id,
    count() > 0 AS existing_account
  FROM matured m
  JOIN events s
    ON s.person_id = m.person_id
    AND s.event = 'user_signed_up'
    AND s.properties.existing_account = true
    AND s.timestamp <= m.exposure_ts + INTERVAL 7 DAY
  GROUP BY m.person_id
),
withdrawn_agg AS (
  -- Earliest withdrawal inside the window. Frozen rule, same as
  -- the synthetic pack: withdrawal inside [exposure, exposure
  -- plus 7 days] and strictly before the first in-window signup
  -- (or with no in-window signup) censors that exposure, even if
  -- a signup and generation follow it. Landing code emits
  -- consent_withdrawn under the old consented distinct id before
  -- destroying it, so accept then decline is censored here and a
  -- re-accept under a new distinct id is a separate person row
  -- that counts once. Withdrawal at or after signup, or after
  -- the window, does not censor.
  SELECT
    m.person_id,
    min(w.timestamp) AS withdrawn_ts
  FROM matured m
  JOIN events w
    ON w.person_id = m.person_id
    AND w.event = 'consent_withdrawn'
    AND w.timestamp >= m.exposure_ts
    AND w.timestamp <= m.exposure_ts + INTERVAL 7 DAY
  GROUP BY m.person_id
),
with_signup AS (
  SELECT
    m.*,
    sa.signup_ts,
    coalesce(ea.existing_account, false) AS existing_account,
    wa.withdrawn_ts
  FROM matured m
  LEFT JOIN signup_agg sa ON sa.person_id = m.person_id
  LEFT JOIN existing_agg ea ON ea.person_id = m.person_id
  LEFT JOIN withdrawn_agg wa ON wa.person_id = m.person_id
),
generation_agg AS (
  -- First success-qualified generation after signup, expressed as
  -- existence. A pre-signup generation never blocks it. Equal
  -- timestamps need explicit order evidence.
  SELECT
    ws.person_id,
    countIf(
      g.properties.generation_success = true
      AND (
        g.timestamp > ws.signup_ts
        OR (g.timestamp = ws.signup_ts
          AND g.properties.generation_after_signup = true)
      )
    ) > 0 AS success,
    countIf(
      g.properties.generation_success = true
      AND g.timestamp = ws.signup_ts
      AND NOT coalesce(g.properties.generation_after_signup = true, false)
    ) > 0 AS equal_ts_no_order
  FROM with_signup ws
  JOIN events g
    ON g.person_id = ws.person_id
    AND g.event = 'generation_requested'
    AND g.timestamp <= ws.exposure_ts + INTERVAL 7 DAY
  GROUP BY ws.person_id
),
scored AS (
  SELECT
    ws.*,
    ws.signup_ts IS NOT NULL
      AND coalesce(ga.success, false) AS success,
    ws.signup_ts IS NOT NULL
      AND coalesce(ga.equal_ts_no_order, false) AS equal_ts_no_order
  FROM with_signup ws
  LEFT JOIN generation_agg ga ON ga.person_id = ws.person_id
  WHERE NOT ws.existing_account
    AND NOT (
      ws.withdrawn_ts IS NOT NULL
      AND (ws.signup_ts IS NULL OR ws.withdrawn_ts < ws.signup_ts)
    )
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
secondaries.

Data-quality tallies reported beside every look, with honest
units. Wording correction: the tally definitions below are
frozen, but tally queries are NOT frozen and do not exist yet.
No tally number may be reported from an ad hoc query. Before
traffic, or at the latest before the first look, each tally
query must be written into this record, executed read-only
against project 321516, and verified against the scripted
profiles and the synthetic pack stage order (pre-enrollment,
tie, exclusions, immature, withdrawal, then scored), because a
tally counted at the wrong stage double-counts persons the
primary query already removed.

- Tallyable from denominator and cohort events: exact-timestamp
  tie, immature, pre-enrollment count-once, exclusions, withdrawal
  censored, equal-timestamp no-order, contamination. Unit is
  persons, as in the synthetic pack. Withdrawal censored counts
  censored exposures under the old episode id, grouped by the
  cohort arm, post, and block of the censored denominator event,
  never by the withdrawal event properties alone; the re-accept
  exposure under its new id is a separate eligible person and is
  not netted against the tally.
- Mismatch is tallyable only as pageviews: consenting `$pageview`
  events carrying the test UTMs on the non-matching arm page,
  grouped by UTM arm and landing page. Unit is pageviews, not
  persons. Decliners and banner-ignorers are invisible to it
  because their pageview is stripped, so it undercounts and must
  be labelled a consenting-pageview count.
- Stripped-UTM arrivals are not tallyable. Landing code emits no
  denominator event for them, the stripped pre-consent pageview
  carries no UTMs, and a stripped arrival is indistinguishable
  from organic or direct traffic. The strip rate by arm is
  unknown and cannot be reported; any design pause rule keyed to
  a stripped-UTM tally cannot operate as written.
- Pricing-first or register-first entry is not tallyable. No
  denominator event fires off the arm pages, so there is no frozen
  count of test-link arrivals that never landed on the matching
  arm page. They are ineligible and invisible, not a tally.

The synthetic pack labels its stripped-UTM and pricing-first cases
injected and unmeasurable for exactly this reason: those
denominator events are hand-injected in the test and are never
emitted live.

## Synthetic pack

`tests/variant-experiment-synthetic.test.js` is the reproducible
pack: 40 labelled episode ids covering fresh and prior consent,
decline, decline then accept, cross-exposure both ways, mismatch,
organic, direct, immature, late generation, merged identity, tie,
generation before signup, equal timestamps with and without order
evidence, existing account, internal, bot, withdrawal with no
signup, withdrawal before a later signup (censored), withdrawal
after signup (not censored), same-arm duplicate denominator at the
earliest timestamp (one row, deterministic post/block), a
same-timestamp duplicate carrying an exclusion flag, duplicate
signup and generation, pre-enrollment re-entry, failed then
successful generation, accept then decline censored in the same
load, accept, decline, re-accept as one human with exactly one
cohort row (same arm and opposite arm), and withdrawal after the
7-day window leaving a matured failure counted. Stripped-UTM and pricing-first cases are
injected and unmeasurable live, labelled as such in the pack. It
runs in CI. It proves the frozen rule logic on synthetic events,
not the HogQL draft, not the live pipeline.

## Still owed before traffic

1. Brandon amendment decision on pre-consent contacts (stripped
   page count, stripped decline count, Google Fonts) above. The
   design requirement is not met literally until he picks amend,
   gate, or hybrid.
2. Scripted profiles in PostHog project 321516: one merged person
   holds denominator, signup, and generation events, on email and
   Google OAuth paths. The HogQL stays a draft until then.
3. App event semantics for the placeholder properties above.
4. Audit blockers outside this batch (category label, price and
   free scope presentation, proof disclosure placement, headline
   claims call) and the design section 11 checklist sign-off.
5. Sustainable posts per week and per-impression data source
   confirmed in this record.
6. Data-quality tally queries written into this record, executed
   read-only, and verified against scripted profiles, per the
   tally wording above. Definitions are frozen; queries are not.
