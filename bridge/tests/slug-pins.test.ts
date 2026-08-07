import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  pinnedSlugFor,
  recordSessionSlug,
  dropPin,
  _resetPinCacheForTests,
} from "../src/slug-pins.js";

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "slug-pins-")), "slug-pins.json");
}

test("record then read a pin", () => {
  const f = tempFile();
  recordSessionSlug("sess-1", "acct-a", f);
  assert.equal(pinnedSlugFor("sess-1", f), "acct-a");
  assert.equal(pinnedSlugFor("sess-2", f), undefined);
});

test("pins survive a cache reset (persisted to disk)", () => {
  const f = tempFile();
  recordSessionSlug("sess-1", "acct-a", f);
  _resetPinCacheForTests(f);
  assert.equal(pinnedSlugFor("sess-1", f), "acct-a");
});

test("re-recording updates the slug", () => {
  const f = tempFile();
  recordSessionSlug("sess-1", "acct-a", f);
  recordSessionSlug("sess-1", "acct-b", f);
  assert.equal(pinnedSlugFor("sess-1", f), "acct-b");
});

test("dropPin forgets a pin, on disk too", () => {
  const f = tempFile();
  recordSessionSlug("sess-1", "acct-a", f);
  dropPin("sess-1", f);
  assert.equal(pinnedSlugFor("sess-1", f), undefined);
  _resetPinCacheForTests(f);
  assert.equal(pinnedSlugFor("sess-1", f), undefined);
});

test("undefined/empty ids are inert", () => {
  const f = tempFile();
  assert.equal(pinnedSlugFor(undefined, f), undefined);
  recordSessionSlug("", "acct-a", f);
  recordSessionSlug("sess-1", "", f);
  assert.equal(pinnedSlugFor("sess-1", f), undefined);
  dropPin(undefined, f); // no throw
});

test("corrupt pins file degrades to no pins, then heals on next record", () => {
  const f = tempFile();
  writeFileSync(f, "{ not json", "utf8");
  assert.equal(pinnedSlugFor("sess-1", f), undefined);
  recordSessionSlug("sess-1", "acct-a", f);
  _resetPinCacheForTests(f);
  assert.equal(pinnedSlugFor("sess-1", f), "acct-a");
});

test("map is bounded: oldest pins are evicted past the cap", () => {
  const f = tempFile();
  for (let i = 0; i < 510; i++) recordSessionSlug(`sess-${i}`, "acct-a", f);
  assert.equal(pinnedSlugFor("sess-0", f), undefined); // evicted
  assert.equal(pinnedSlugFor("sess-509", f), "acct-a"); // newest kept
  const raw = JSON.parse(readFileSync(f, "utf8"));
  assert.ok(Object.keys(raw.pins).length <= 500);
});
