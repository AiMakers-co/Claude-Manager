import "./helpers/test-home.js"; // must precede any src/config.js importer (store.ts imports config)
import assert from "node:assert/strict";
import test from "node:test";

import { loadChats, saveChats } from "../src/store.js";

test("per-chat sticky/window/prompted survive a chats.json round-trip", () => {
  const jid = "12345678901@s.whatsapp.net";
  saveChats({
    [jid]: {
      cwd: "/tmp/project",
      provider: "claude",
      sessions: { "mention:claude:@computer": "sess-1" },
      sticky: "on",
      windowMinutes: 60,
      stickyPrompted: true,
    },
    // A chat with the OFF choice and no window override must round-trip too.
    "other@s.whatsapp.net": { cwd: "/tmp/other", provider: "codex", sticky: "off" },
  });
  // flushNow does a synchronous tmp+rename write, so the file is on disk now.
  saveChats.flushNow();

  const loaded = loadChats();
  const a = loaded[jid];
  assert.ok(a, "the sticky-on chat must load");
  assert.equal(a.sticky, "on");
  assert.equal(a.windowMinutes, 60);
  assert.equal(a.stickyPrompted, true);
  assert.equal(a.cwd, "/tmp/project");
  assert.equal(a.provider, "claude");

  const b = loaded["other@s.whatsapp.net"];
  assert.ok(b, "the sticky-off chat must load");
  assert.equal(b.sticky, "off");
  assert.equal(b.windowMinutes, undefined);
  assert.equal(b.stickyPrompted, undefined);
});
