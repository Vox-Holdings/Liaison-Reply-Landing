// Reproducible synthetic pack for the frozen variant experiment
// query (docs/experiment-calm-test-2026-12.md). This reference
// implementation mirrors the HogQL semantics case by case. It
// proves the query logic on labelled synthetic events. It does not
// prove the live pipeline, app-side merge, or generation semantics.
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
    stripped_utm: 0,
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
      if (d.utm !== "full") tally.stripped_utm += 1;
      else if (!qualifying(d)) tally.mismatch += 1;
    }
    const qual = denoms.filter(qualifying).sort((x, y) => x.ts - y.ts);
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
      earliest.excluded ||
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
    // Withdrawal before success censors, never counts as failure.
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
  ["P08", [denom("P08", "b", T, { path: "/" })], null, "mismatch B UTMs on homepage"],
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
  ["P24", [denom("P24", "a", T, { utm: "stripped" })], null, "stripped UTMs ineligible"],
  ["P25", [denom("P25", "b", T, { path: "/pricing.html" })], null, "pricing first entry mismatch"],
  ["P26", [denom("P26", "a", T), ev("P26", "user_signed_up", T + DAY), ev("P26", "generation_requested", T + 2 * DAY, { success: true })], { arm: "a", success: true }, "prior consent A success"],
  ["P27", [ev("P27", "user_signed_up", T - 10 * DAY), denom("P27", "a", T), ev("P27", "user_signed_up", T + DAY), ev("P27", "generation_requested", T + 2 * DAY, { success: true })], { arm: "a", success: true }, "earlier signup does not block in-window signup"],
  ["P28", [denom("P28", "a", ENROLL_START - DAY), denom("P28", "a", T), ev("P28", "user_signed_up", T + DAY), ev("P28", "generation_requested", T + 2 * DAY, { success: true })], null, "pre-enrollment count once, no re-entry"],
  ["P29", [denom("P29", "b", T), ev("P29", "user_signed_up", T + DAY), ev("P29", "generation_requested", T + 2 * DAY, { success: false }), ev("P29", "generation_requested", T + 3 * DAY, { success: true })], { arm: "b", success: true }, "failed generation then success-qualified"],
  ["P30", [denom("P30", "b", T), ev("P30", "user_signed_up", T + DAY), ev("P30", "generation_requested", T + 2 * DAY, { success: false })], { arm: "b", success: false }, "failed generation only"],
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
    }
  }
  assert.deepEqual(tally, {
    mismatch: 2,
    stripped_utm: 1,
    tie_ineligible: 1,
    immature_excluded: 1,
    pre_enrollment_count_once: 1,
    excluded: 3,
    withdrawn_censored: 1,
    equal_ts_no_order: 1,
    contaminated: 3,
  });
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
