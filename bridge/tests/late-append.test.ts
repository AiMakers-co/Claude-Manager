import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatLateNotice,
  isLateAlreadyKnown,
  isLateCarryFresh,
  isOwnOutboundLate,
  shouldPersistLate,
  LATE_NOTICE_MAX_AGE_S,
  LATE_PERSIST_MAX_AGE_S,
  GROUNDING_NOTE,
  CHANNEL_NOTE,
} from "../src/index.js";
import { AUTOMATION_MARKER, botReplyPrefixes } from "../src/replies.js";

const PREFIXES = botReplyPrefixes();

const NOW = 1_800_000_000; // fixed clock, unix seconds

/** Unix seconds for a local wall-clock time today — the notice renders local. */
function at(hh: number, mm: number): number {
  const d = new Date();
  d.setHours(hh, mm, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

test("late append: recent message is persisted", () => {
  assert.equal(shouldPersistLate({ ts: NOW - 600, isEcho: false, hasContent: true }, NOW), true);
});

test("late append: bridge echo is never persisted", () => {
  assert.equal(shouldPersistLate({ ts: NOW - 600, isEcho: true, hasContent: true }, NOW), false);
});

test("late append: history-sync replay older than the cap is skipped", () => {
  const old = NOW - LATE_PERSIST_MAX_AGE_S - 1;
  assert.equal(shouldPersistLate({ ts: old, isEcho: false, hasContent: true }, NOW), false);
});

test("late append: message exactly at the age cap is persisted", () => {
  const edge = NOW - LATE_PERSIST_MAX_AGE_S;
  assert.equal(shouldPersistLate({ ts: edge, isEcho: false, hasContent: true }, NOW), true);
});

test("late append: missing timestamp is skipped", () => {
  assert.equal(shouldPersistLate({ ts: 0, isEcho: false, hasContent: true }, NOW), false);
});

// ── The 2026-08-05 misfire: content-free protocol frames announced as
// "late messages", then announced again ────────────────────────────────────

test("late append: a content-free protocol frame is never counted", () => {
  // Every late batch that day landed <1s after one of the bridge's own sends
  // and wrote ZERO store rows — persistOne drops "!text && !att", so counting
  // them promised a recording that never existed.
  assert.equal(shouldPersistLate({ ts: NOW - 60, isEcho: false, hasContent: false }, NOW), false);
});

test("late append: the bridge's own outbound echo is excluded by every tell", () => {
  // Marker intact (normal wire frame).
  assert.equal(
    isOwnOutboundLate({ fromMe: true, text: `${AUTOMATION_MARKER}Computer: done` }, PREFIXES),
    true,
  );
  // Marker stripped by a linked-device sync, visible bot label survives.
  assert.equal(
    isOwnOutboundLate({ fromMe: true, text: "Computer: Got most of it." }, PREFIXES),
    true,
  );
  // A machinery notice — including the late notice itself, which echoes back.
  assert.equal(
    isOwnOutboundLate(
      { fromMe: true, text: "⚙ 1 late message from 17:03 recorded, not run — resend to action it." },
      PREFIXES,
    ),
    true,
  );
});

test("late append: the owner's own messages are NOT treated as bridge echoes", () => {
  // Mark messages the bridge from the SAME account, so fromMe is true for his
  // real messages too — excluding on fromMe alone would silence him entirely.
  assert.equal(
    isOwnOutboundLate({ fromMe: true, text: "Also share the quarterly figures here" }, PREFIXES),
    false,
  );
  assert.equal(isOwnOutboundLate({ fromMe: false, text: "Computer: done" }, PREFIXES), false);
});

test("late append: an already-announced id is never counted again after a reconnect", () => {
  const id = "3EB042FF17180C96FD2EDBE17EE15A6E0B3B148A";
  const notified = new Set<string>([id]);
  // A reconnect wipes every in-memory set and the processed FIFO has evicted
  // the id — the durable late-notified list is the only thing left that knows.
  const emptySession = [
    (i: string) => new Set<string>().has(i),
    (i: string) => new Set<string>().has(i),
  ];
  assert.equal(isLateAlreadyKnown(id, emptySession), false, "nothing else remembers it");
  assert.equal(
    isLateAlreadyKnown(id, [...emptySession, (i: string) => notified.has(i)]),
    true,
    "the durable notified list must still suppress the re-notice",
  );
});

test("late append: a message that actually RAN is never announced", () => {
  const id = "3AA34B049F7ACED8BF81";
  const journalHasSource = (i: string) => i === id; // durable turn journal
  assert.equal(isLateAlreadyKnown(id, [journalHasSource]), true);
});

test("late append: an id absent everywhere is still counted", () => {
  assert.equal(isLateAlreadyKnown("brand-new-id", [(i: string) => i === "other"]), false);
});

test("late append: a frame with no id is never deduped away", () => {
  assert.equal(isLateAlreadyKnown(undefined, [() => true]), false);
});

test("late carry: a count held past the notice window is dropped, not re-fired", () => {
  const counted = NOW - LATE_NOTICE_MAX_AGE_S - 1;
  assert.equal(isLateCarryFresh({ n: 2, firstTs: counted, lastTs: counted }, NOW), false);
});

test("late carry: a fresh held-back count still goes out", () => {
  const counted = NOW - 60;
  assert.equal(isLateCarryFresh({ n: 2, firstTs: counted, lastTs: counted }, NOW), true);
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
