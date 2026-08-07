import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatLateNotice,
  shouldPersistLate,
  LATE_PERSIST_MAX_AGE_S,
  GROUNDING_NOTE,
  CHANNEL_NOTE,
} from "../src/index.js";

const NOW = 1_800_000_000; // fixed clock, unix seconds

/** Unix seconds for a local wall-clock time today — the notice renders local. */
function at(hh: number, mm: number): number {
  const d = new Date();
  d.setHours(hh, mm, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

test("late append: recent message is persisted", () => {
  assert.equal(shouldPersistLate({ ts: NOW - 600, isEcho: false }, NOW), true);
});

test("late append: bridge echo is never persisted", () => {
  assert.equal(shouldPersistLate({ ts: NOW - 600, isEcho: true }, NOW), false);
});

test("late append: history-sync replay older than the cap is skipped", () => {
  const old = NOW - LATE_PERSIST_MAX_AGE_S - 1;
  assert.equal(shouldPersistLate({ ts: old, isEcho: false }, NOW), false);
});

test("late append: message exactly at the age cap is persisted", () => {
  const edge = NOW - LATE_PERSIST_MAX_AGE_S;
  assert.equal(shouldPersistLate({ ts: edge, isEcho: false }, NOW), true);
});

test("late append: missing timestamp is skipped", () => {
  assert.equal(shouldPersistLate({ ts: 0, isEcho: false }, NOW), false);
});

test("late notice: one message reads singular, single time, no invented cause", () => {
  const t = at(14, 7);
  assert.equal(
    formatLateNotice({ n: 1, firstTs: t, lastTs: t }),
    "1 late message from 14:07 recorded, not run — resend to action it.",
  );
});

test("late notice: a batch spanning minutes renders a time range", () => {
  assert.equal(
    formatLateNotice({ n: 3, firstTs: at(14, 7), lastTs: at(14, 31) }),
    "3 late messages from 14:07–14:31 recorded, not run — resend to action them.",
  );
});

test("late notice: a batch inside one minute stays a single time", () => {
  const t = at(9, 5);
  assert.equal(
    formatLateNotice({ n: 2, firstTs: t, lastTs: t + 45 }),
    "2 late messages from 09:05 recorded, not run — resend to action them.",
  );
});

test("channel note: explains ⚙ machinery lines, menus, and slash commands", () => {
  assert.match(CHANNEL_NOTE, /"⚙"/);
  assert.match(CHANNEL_NOTE, /never answer their menus/);
  assert.match(CHANNEL_NOTE, /\/settings/);
  assert.match(CHANNEL_NOTE, /answer from this note instead of guessing/);
});

test("grounding note: present and states the two hard rules", () => {
  assert.ok(GROUNDING_NOTE.length > 100);
  assert.match(GROUNDING_NOTE, /NEVER substitute your own memory/);
  assert.match(GROUNDING_NOTE, /ask them to resend/);
  assert.match(GROUNDING_NOTE, /ground your answer in that file FIRST/);
});
