// Reproducible synthetic pack for the variant experiment query
// (docs/experiment-calm-test-2026-12.md). This reference
// implementation encodes the same frozen rules the HogQL draft is
// intended to encode; it is not proof the HogQL mirrors it. The
// HogQL is a draft until scripted PostHog profiles prove the live
// semantics. This pack proves the rule logic on labelled synthetic
// events only. It does not prove the live pipeline, app-side
// merge, or generation semantics.
//
// Two cases are injected and unmeasurable live: stripped-UTM
// (P24) and pricing-first (P25) denominator events are never
// emitted by landing code, so neither can be tallied in PostHog.
// They test eligibility logic only. Mismatch (P08) is tallyable
// live, but as consenting pageviews with test UTMs on the wrong
// page, not as denominator events; the synthetic mismatch count
// here is not the live tally unit.
const test = require("node:test");
const assert = require("node:assert/strict");

const DAY = 86400000;
const ENROLL_START = Date.parse("2026-12-20T00:00:00Z");
const ENROLL_END = ENROLL_START + 30 * DAY;
const ANALYSIS = ENROLL_START + 35 * DAY;

// Event shape: { person, event, ts, arm, post, block, path, utm,
//   success, orderAfterSignup, excluded, existingAccount }
// Denominator candidates are test_landing_viewed events only, as
// fired by landing code for consenting qualifying test links.
function denom(person, arm, ts, extra = {}) {
  return {
    person,
    event: "test_landing_viewed",
    ts,
    arm,
    post: extra.post || (arm === "a" ? "p001" : "p002"),
    block: extra.block || "b01",
    path: extra.path || (arm === "a" ? "/" : "/calm/"),
    utm: extra.utm || "full",
    excluded: extra.excluded || null,
  };
}
function ev(person, event, ts, extra = {}) {
  return { person, event, ts, ...extra };
}

function qualifying(e) {
  if (e.event !== "test_landing_viewed" || e.utm !== "full") return false;
  if (e.arm === "a") return e.path === "/" || e.path === "/index.html";
  if (e.arm === "b") return e.path === "/calm/" || e.path === "/calm/index.html";
  return false;
}

function analyze(events) {
  const byPerson = new Map();
  for (const e of events) {
    if (!byPerson.has(e.person)) byPerson.set(e.person, []);
    byPerson.get(e.person).push(e);
  }
  const rows = [];
  const tally = {
    mismatch: 0,
    stripped_utm_injected_unmeasurable: 0,
    pricing_first_injected_unmeasurable: 0,
    tie_ineligible: 0,
    immature_excluded: 0,
    pre_enrollment_count_once: 0,
    excluded: 0,
    withdrawn_censored: 0,
    equal_ts_no_order: 0,
    contaminated: 0,
  };
  for (const [person, list] of byPerson) {
    const denoms = list.filter((e) => e.event === "test_landing_viewed");
    for (const d of denoms) {
      if (d.utm !== "full") tally.stripped_utm_injected_unmeasurable += 1;
      else if (d.path === "/pricing.html" || d.path === "/pricing/")
        tally.pricing_first_injected_unmeasurable += 1;
      else if (!qualifying(d)) tally.mismatch += 1;
    }
    // Deterministic earliest row: timestamp, then post, then block,
    // so same-arm duplicates at the earliest timestamp collapse to
    // one cohort row with a stable post/block pair.
    const qual = denoms
      .filter(qualifying)
      .sort(
        (x, y) =>
          x.ts - y.ts ||
          String(x.post).localeCompare(String(y.post)) ||
          String(x.block).localeCompare(String(y.block)),
      );
    if (!qual.length) continue;
    const earliest = qual[0];
    // Count once: earliest qualifying exposure ever decides. A
    // pre-enrollment earliest exposure cannot re-enter later.
    if (earliest.ts < ENROLL_START) {
      tally.pre_enrollment_count_once += 1;
      continue;
    }
    if (earliest.ts >= ENROLL_END) continue;
    // Exact timestamp opposite-arm tie: ineligible.
    const tiedArms = new Set(
      qual.filter((d) => d.ts === earliest.ts).map((d) => d.arm),
    );
    if (tiedArms.size > 1) {
      tally.tie_ineligible += 1;
      continue;
    }
    const exposure = earliest.ts;
    const windowEnd = exposure + 7 * DAY;
    const signups = list
      .filter((e) => e.event === "user_signed_up")
      .sort((x, y) => x.ts - y.ts);
    // Exclusions frozen before traffic: internal, test, bot on the
    // denominator event, or an existing account at signup.
    const excluded =
      qual.some((d) => d.ts === earliest.ts && d.excluded) ||
      signups.some((s) => s.existingAccount && s.ts <= windowEnd);
    if (excluded) {
      tally.excluded += 1;
      continue;
    }
    if (windowEnd > ANALYSIS) {
      tally.immature_excluded += 1;
      continue;
    }
    // First signup inside the window, never a global minimum that
    // lets an earlier signup block a later in-window one.
    const signup = signups.find((s) => s.ts >= exposure && s.ts <= windowEnd);
    // Frozen withdrawal rule, same in the HogQL draft: withdrawal
    // strictly before the first in-window signup censors the
    // person, even if a signup (and generation) follows it.
    // Withdrawal at or after signup does not censor; the person
    // already converted. Censored never counts as failure.
    const withdrawn = list.some(
      (e) =>
        e.event === "consent_withdrawn" &&
        e.ts >= exposure &&
        e.ts <= windowEnd &&
        (!signup || e.ts < signup.ts),
    );
    if (withdrawn) {
      tally.withdrawn_censored += 1;
      continue;
    }
    let success = false;
    if (signup) {
      // First success-qualified generation after signup inside the
      // window. Pre-signup generations never block it. Equal
      // timestamps need explicit order evidence.
      const gens = list
        .filter(
          (e) =>
            e.event === "generation_requested" &&
            e.success === true &&
            e.ts <= windowEnd &&
            (e.ts > signup.ts ||
              (e.ts === signup.ts && e.orderAfterSignup === true)),
        )
        .sort((x, y) => x.ts - y.ts);
      success = gens.length > 0;
      if (
        !success &&
        list.some(
          (e) =>
            e.event === "generation_requested" &&
            e.success === true &&
            e.ts === signup.ts &&
            e.orderAfterSignup !== true,
        )
      ) {
        tally.equal_ts_no_order += 1;
      }
    }
    const contaminated = qual.some((d) => d.arm !== earliest.arm);
    if (contaminated) tally.contaminated += 1;
    rows.push({
      person,
      arm: earliest.arm,
      post: earliest.post,
      block: earliest.block,
      success,
      contaminated,
    });
  }
  const summary = {};
  for (const arm of ["a", "b"]) {
    const armRows = rows.filter((r) => r.arm === arm);
    const posts = {};
    for (const r of armRows) posts[r.post] = (posts[r.post] || 0) + 1;
    const maxShare = armRows.length
      ? Math.max(...Object.values(posts)) / armRows.length
      : 0;
    summary[arm] = {
      denominator: armRows.length,
      successes: armRows.filter((r) => r.success).length,
      posts,
      max_post_share: maxShare,
    };
  }
  return { rows, tally, summary };
}

const T = ENROLL_START + DAY;
const CASES = [
  // [person, events, expected row or null, note]
  ["P01", [denom("P01", "a", T), ev("P01", "user_signed_up", T + DAY), ev("P01", "generation_requested", T + 2 * DAY, { success: true })], { arm: "a", success: true }, "fresh A success"],
  ["P02", [denom("P02", "b", T), ev("P02", "user_signed_up", T + DAY)], { arm: "b", success: false }, "B signup only"],
  ["P03", [ev("P03", "landing_cookie_action", T, { action: "necessary_only" })], null, "A decline, no denominator"],
  ["P04", [ev("P04", "landing_cookie_action", T, { action: "necessary_only" })], null, "B decline, no denominator"],
  ["P05", [denom("P05", "b", T), denom("P05", "b", T + 3600000), ev("P05", "user_signed_up", T + DAY), ev("P05", "user_signed_up", T + DAY + 1), ev("P05", "generation_requested", T + 2 * DAY, { success: true }), ev("P05", "generation_requested", T + 2 * DAY + 1, { success: true })], { arm: "b", success: true }, "prior B duplicates dedupe"],
  ["P06", [denom("P06", "a", T), denom("P06", "b", T + DAY), ev("P06", "user_signed_up", T + 2 * DAY), ev("P06", "generation_requested", T + 3 * DAY, { success: true })], { arm: "a", success: true, contaminated: true }, "A then B cross"],
  ["P07", [denom("P07", "b", T), denom("P07", "a", T + DAY)], { arm: "b", success: false, contaminated: true }, "B then A cross"],
  ["P08", [denom("P08", "b", T, { path: "/" })], null, "mismatch B UTMs on homepage; live tally unit is consenting pageviews"],
  ["P09", [ev("P09", "$pageview", T, { path: "/" })], null, "organic homepage consenter"],
  ["P10", [ev("P10", "$pageview", T, { path: "/calm/" })], null, "direct calm, no UTMs"],
  ["P11", [denom("P11", "a", ENROLL_END - DAY)], null, "immature"],
  ["P12", [denom("P12", "b", T), ev("P12", "user_signed_up", T + 6 * DAY), ev("P12", "generation_requested", T + 8 * DAY, { success: true })], { arm: "b", success: false }, "late generation"],
  ["P13", [denom("P13", "b", T), denom("P13", "a", T + DAY), ev("P13", "user_signed_up", T + 2 * DAY), ev("P13", "generation_requested", T + 2 * DAY + 1000, { success: true })], { arm: "b", success: true, contaminated: true }, "merged identity, B earlier"],
  ["P14", [denom("P14", "a", T), denom("P14", "b", T)], null, "exact tie ineligible"],
  ["P15", [ev("P15", "landing_cookie_action", T, { action: "necessary_only" }), denom("P15", "b", T + 60000)], { arm: "b", success: false }, "decline then accept counts"],
  ["P16", [denom("P16", "a", T), ev("P16", "generation_requested", T + DAY, { success: true }), ev("P16", "user_signed_up", T + 2 * DAY), ev("P16", "generation_requested", T + 3 * DAY, { success: true })], { arm: "a", success: true }, "generation before signup, then after"],
  ["P17", [denom("P17", "a", T), ev("P17", "generation_requested", T + DAY, { success: true }), ev("P17", "user_signed_up", T + 2 * DAY)], { arm: "a", success: false }, "generation before signup only"],
  ["P18", [denom("P18", "b", T), ev("P18", "user_signed_up", T + DAY), ev("P18", "generation_requested", T + DAY, { success: true })], { arm: "b", success: false }, "equal ts, no order evidence"],
  ["P19", [denom("P19", "b", T), ev("P19", "user_signed_up", T + DAY), ev("P19", "generation_requested", T + DAY, { success: true, orderAfterSignup: true })], { arm: "b", success: true }, "equal ts with order evidence"],
  ["P20", [denom("P20", "a", T), ev("P20", "user_signed_up", T + DAY, { existingAccount: true }), ev("P20", "generation_requested", T + 2 * DAY, { success: true })], null, "existing account excluded"],
  ["P21", [denom("P21", "a", T, { excluded: "internal" })], null, "internal excluded"],
  ["P22", [denom("P22", "b", T, { excluded: "bot" })], null, "bot excluded"],
  ["P23", [denom("P23", "b", T), ev("P23", "consent_withdrawn", T + DAY)], null, "withdrawal censored"],
  ["P24", [denom("P24", "a", T, { utm: "stripped" })], null, "INJECTED stripped UTMs, unmeasurable live, ineligible if emitted"],
  ["P25", [denom("P25", "b", T, { path: "/pricing.html" })], null, "INJECTED pricing-first entry, unmeasurable live, ineligible if emitted"],
  ["P26", [denom("P26", "a", T), ev("P26", "user_signed_up", T + DAY), ev("P26", "generation_requested", T + 2 * DAY, { success: true })], { arm: "a", success: true }, "prior consent A success"],
  ["P27", [ev("P27", "user_signed_up", T - 10 * DAY), denom("P27", "a", T), ev("P27", "user_signed_up", T + DAY), ev("P27", "generation_requested", T + 2 * DAY, { success: true })], { arm: "a", success: true }, "earlier signup does not block in-window signup"],
  ["P28", [denom("P28", "a", ENROLL_START - DAY), denom("P28", "a", T), ev("P28", "user_signed_up", T + DAY), ev("P28", "generation_requested", T + 2 * DAY, { success: true })], null, "pre-enrollment count once, no re-entry"],
  ["P29", [denom("P29", "b", T), ev("P29", "user_signed_up", T + DAY), ev("P29", "generation_requested", T + 2 * DAY, { success: false }), ev("P29", "generation_requested", T + 3 * DAY, { success: true })], { arm: "b", success: true }, "failed generation then success-qualified"],
  ["P30", [denom("P30", "b", T), ev("P30", "user_signed_up", T + DAY), ev("P30", "generation_requested", T + 2 * DAY, { success: false })], { arm: "b", success: false }, "failed generation only"],
  ["P31", [denom("P31", "b", T), ev("P31", "consent_withdrawn", T + DAY), ev("P31", "user_signed_up", T + 2 * DAY), ev("P31", "generation_requested", T + 3 * DAY, { success: true })], null, "withdrawal before signup censors even though signup and generation follow"],
  ["P32", [denom("P32", "a", T), ev("P32", "user_signed_up", T + DAY), ev("P32", "consent_withdrawn", T + 2 * DAY), ev("P32", "generation_requested", T + 3 * DAY, { success: true })], { arm: "a", success: true }, "withdrawal after signup does not censor under the frozen rule"],
  ["P33", [denom("P33", "b", T, { post: "p010", block: "b02" }), denom("P33", "b", T, { post: "p009", block: "b01" }), ev("P33", "user_signed_up", T + DAY), ev("P33", "generation_requested", T + 2 * DAY, { success: true })], { arm: "b", success: true, post: "p009", block: "b01" }, "same-arm duplicate denominator at earliest timestamp dedupes to one row, deterministic post/block"],
  ["P34", [denom("P34", "a", T, { post: "p001" }), denom("P34", "a", T, { post: "p002", excluded: "internal" })], null, "same-timestamp duplicate with an exclusion flag excludes the person"],
  // Accept, decline, re-accept is one human across two episode
  // ids: landing code emits consent_withdrawn under the old id
  // before destroying it, so the old exposure is censored, never
  // a denominator failure, and the re-accept exposure under the
  // new id is the one eligible cohort row. Person keys here are
  // episode ids, exactly as PostHog sees the two distinct ids.
  ["P35", [denom("P35", "b", T), ev("P35", "consent_withdrawn", T + 60000)], null, "accept then decline same load: old exposure censored, not a failure"],
  ["P36", [denom("P36", "b", T), ev("P36", "consent_withdrawn", T + 60000)], null, "human H1 old episode: accept, decline, censored"],
  ["P37", [denom("P37", "b", T + 120000), ev("P37", "user_signed_up", T + DAY), ev("P37", "generation_requested", T + 2 * DAY, { success: true })], { arm: "b", success: true }, "human H1 new episode: re-accept counts once, success"],
  ["P38", [denom("P38", "a", T), ev("P38", "consent_withdrawn", T + 60000)], null, "human H2 old episode arm A: accept, decline, censored"],
  ["P39", [denom("P39", "b", T + 120000)], { arm: "b", success: false }, "human H2 new episode arm B: re-accept is a new eligible exposure, not contamination, counts once"],
  ["P40", [denom("P40", "a", T), ev("P40", "consent_withdrawn", T + 8 * DAY)], { arm: "a", success: false }, "withdrawal after the 7-day window does not censor a matured failure"],
];

test("synthetic pack: every case matches its expected outcome", () => {
  const events = CASES.flatMap(([, list]) => list);
  const { rows, tally, summary } = analyze(events);
  const byPerson = new Map(rows.map((r) => [r.person, r]));
  for (const [person, , expected, note] of CASES) {
    const row = byPerson.get(person) || null;
    if (!expected) {
      assert.equal(row, null, `${person} ${note}`);
    } else {
      assert.ok(row, `${person} ${note}`);
      assert.equal(row.arm, expected.arm, `${person} ${note}`);
      assert.equal(row.success, expected.success, `${person} ${note}`);
      assert.equal(
        row.contaminated,
        Boolean(expected.contaminated),
        `${person} ${note}`,
      );
      if (expected.post) assert.equal(row.post, expected.post, `${person} ${note}`);
      if (expected.block) assert.equal(row.block, expected.block, `${person} ${note}`);
    }
  }
  assert.deepEqual(tally, {
    mismatch: 1,
    stripped_utm_injected_unmeasurable: 1,
    pricing_first_injected_unmeasurable: 1,
    tie_ineligible: 1,
    immature_excluded: 1,
    pre_enrollment_count_once: 1,
    excluded: 4,
    withdrawn_censored: 5,
    equal_ts_no_order: 1,
    contaminated: 3,
  });
  // One row per person, duplicate earliest timestamps included.
  assert.equal(new Set(rows.map((r) => r.person)).size, rows.length);
  // One human, one cohort row across accept, decline, re-accept:
  // the censored old episode never sits beside the new row.
  assert.equal(rows.filter((r) => ["P36", "P37"].includes(r.person)).length, 1);
  assert.equal(rows.filter((r) => ["P38", "P39"].includes(r.person)).length, 1);
  console.log(
    `synthetic summary: arm a denominator=${summary.a.denominator} successes=${summary.a.successes}; ` +
      `arm b denominator=${summary.b.denominator} successes=${summary.b.successes}; ` +
      `tally=${JSON.stringify(tally)}`,
  );
});

test("synthetic pack: post share caps are computable per arm", () => {
  const events = [];
  for (let i = 0; i < 10; i += 1) {
    events.push(
      denom(`S${i}`, "a", T + i, { post: i < 3 ? "p001" : `p1${i}`, block: "b01" }),
    );
  }
  const { summary } = analyze(events);
  assert.equal(summary.a.denominator, 10);
  assert.equal(summary.a.max_post_share, 0.3);
});
