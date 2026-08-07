// Short-reply context (2026-07-23): a bare "1"/"yes" must carry the bridge's
// last durable outbound message as context — real incidents: numbered menus
// from background jobs the chat lane's session had never seen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { composeShortReplyContext, SHORT_REPLY_WINDOW_MS } from "../src/index.js";

const NOW = 1_800_000_000_000;
const menu = { text: "What do you want?\n1. New password\n2. Keep it", ts: NOW - 60_000 };

test("bare number within window gets the last outbound as context", () => {
  const out = composeShortReplyContext("1", menu, NOW);
  assert.ok(out.startsWith("[Context:"));
  assert.ok(out.includes("1. New password"));
  assert.ok(out.endsWith("User reply: 1"));
});

test("yes/push/ok variants qualify", () => {
  for (const t of ["yes", "Push", " ok. ", "2!"]) {
    assert.ok(composeShortReplyContext(t, menu, NOW).startsWith("[Context:"), t);
  }
});

test("normal task text is untouched", () => {
  const t = "@computer check the Nora website settings please";
  assert.equal(composeShortReplyContext(t, menu, NOW), t);
});

test("stale outbound (past window) is ignored", () => {
  const stale = { ...menu, ts: NOW - SHORT_REPLY_WINDOW_MS - 1 };
  assert.equal(composeShortReplyContext("1", stale, NOW), "1");
});

test("no recorded outbound leaves the reply untouched", () => {
  assert.equal(composeShortReplyContext("1", undefined, NOW), "1");
});
