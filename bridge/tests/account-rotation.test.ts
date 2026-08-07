import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classify429,
  detectQuotaExhaustion,
  parseResetTime,
} from "../src/account-rotation.js";

/**
 * Pure-function coverage for the rotation module. Everything here is
 * side-effect free — no health file, no network, no credential reads.
 */

// ── parseResetTime ──────────────────────────────────────────────────────────

test("parseResetTime: relative offsets", () => {
  const before = Date.now();
  const hours = parseResetTime("usage limit reached · resets in 2 hours");
  assert.ok(hours);
  const dh = Date.parse(hours!) - before;
  assert.ok(dh > 1.9 * 3_600_000 && dh < 2.2 * 3_600_000, `got ${dh}ms`);

  const mins = parseResetTime("resets in 30 minutes");
  assert.ok(mins);
  const dm = Date.parse(mins!) - before;
  assert.ok(dm > 29 * 60_000 && dm < 31 * 60_000, `got ${dm}ms`);
});

test("parseResetTime: month-name form parses the DAY as a day, not an hour", () => {
  const iso = parseResetTime("You've hit your weekly limit · resets Jul 10, 6pm");
  assert.ok(iso);
  const d = new Date(iso!);
  assert.equal(d.getUTCMonth(), 6); // July
  assert.equal(d.getUTCDate(), 10); // the 10th — not 10:00
  assert.equal(d.getUTCHours(), 18); // 6pm
});

test("parseResetTime: month-name date already past rolls into next year", () => {
  // Whatever "today" is, a date one month BEHIND us must not resolve to the past
  // (a New Year crossing would otherwise produce an instantly-expired hold).
  const now = new Date();
  const past = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  past.setUTCMonth(past.getUTCMonth() - 1);
  const mon = past.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const iso = parseResetTime(`resets ${mon} 5, 6pm`);
  assert.ok(iso, "should still parse");
  assert.ok(Date.parse(iso!) > Date.now(), `${iso} must be in the future`);
});

test("parseResetTime: bare wall-clock resolves to the next UTC occurrence", () => {
  const iso = parseResetTime("You're out of extra usage · resets 6am (UTC)");
  assert.ok(iso);
  const d = new Date(iso!);
  assert.equal(d.getUTCHours(), 6);
  assert.equal(d.getUTCMinutes(), 0);
  assert.ok(d.getTime() > Date.now());
});

test("parseResetTime: full date string", () => {
  const iso = parseResetTime("resets Wed, 10 Jun 2099 13:00:00 GMT");
  assert.ok(iso);
  assert.equal(new Date(iso!).getUTCFullYear(), 2099);
});

test("parseResetTime: no reset clause is null (never a guess)", () => {
  assert.equal(parseResetTime("usage limit reached"), null);
  assert.equal(parseResetTime("something else entirely"), null);
});

// ── detectQuotaExhaustion ───────────────────────────────────────────────────

test("detectQuotaExhaustion: the real cap notices are caught", () => {
  for (const notice of [
    "You're out of extra usage · resets 6am (UTC)",
    "Usage limit reached · resets at 13:00 (UTC)",
    "You've hit your weekly limit · resets Jul 10, 6pm",
    "You have exceeded your usage limit",
    "5-hour limit reached · resets in 2 hours",
  ]) {
    assert.equal(detectQuotaExhaustion(notice).exhausted, true, notice);
  }
});

test("detectQuotaExhaustion: a bare 429 is NEVER quota (hard rule)", () => {
  assert.equal(detectQuotaExhaustion("429 rate_limit_error").exhausted, false);
  assert.equal(detectQuotaExhaustion("Error: rate limited, please retry").exhausted, false);
  assert.equal(detectQuotaExhaustion("").exhausted, false);
  assert.equal(detectQuotaExhaustion(null).exhausted, false);
});

test("detectQuotaExhaustion: prose false-positives carry NO reset time", () => {
  // The patterns are a loose trigger by design and DO fire on ordinary prose
  // like this — which is exactly why the caller gates on (a) a short, tool-free
  // reply and (b) either a live /usage probe or an explicit reset clause.
  // Neither of these can produce a reset time, so neither can mark an account.
  for (const prose of [
    "The daily budget limit reached in the report was £400.",
    "Their API rate limit exceeded ours by a wide margin.",
  ]) {
    const sig = detectQuotaExhaustion(prose);
    assert.equal(sig.exhausted, true, "loose trigger fires (documented hazard)");
    assert.equal(sig.resetsAt, null, "but no reset clause → caller must not mark");
  }
});

// ── classify429 ─────────────────────────────────────────────────────────────

test("classify429: explicit cap notice in the body → quota-exhausted", () => {
  const r = classify429(
    {},
    JSON.stringify({ error: { message: "You're out of extra usage · resets 6am (UTC)" } }),
  );
  assert.equal(r.kind, "quota-exhausted");
  assert.ok(r.resetsAt);
});

test("classify429: rate-limit headers → rate-limited (wait, never rotate)", () => {
  const r = classify429({ "Retry-After": "30" }, JSON.stringify({ error: { message: "rate_limit_error" } }));
  assert.equal(r.kind, "rate-limited");
  assert.equal(r.retryAfterSec, 30);

  const viaReset = classify429({ "anthropic-ratelimit-unified-5h-reset": "2026-07-29T10:00:00Z" }, "{}");
  assert.equal(viaReset.kind, "rate-limited");
});

test("classify429: no headers + generic body → spurious (retry, never mark)", () => {
  const r = classify429({}, "Error");
  assert.equal(r.kind, "spurious");
  assert.equal(r.hasRateHeaders, false);
  assert.equal(r.resetsAt, null);
});

test("classify429: header lookup is case-insensitive for plain objects", () => {
  assert.equal(classify429({ "RETRY-AFTER": "5" }, "").kind, "rate-limited");
  assert.equal(classify429(new Headers({ "retry-after": "5" }), "").kind, "rate-limited");
});
