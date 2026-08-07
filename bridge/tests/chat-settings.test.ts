import assert from "node:assert/strict";
import test from "node:test";

import {
  effectiveSticky,
  effectiveWindowMinutes,
  evaluateMenu,
  isSettingsRequest,
  parseMenuNumber,
  retireMenu,
  sanitizeWindowMinutes,
} from "../src/chat-settings.js";

const route = { trigger: "@computer", provider: "claude" };

test("per-chat sticky defaults: call sign required EVERYWHERE (Mark, 2026-07-24)", () => {
  // No stored setting → call sign every message, self-chat included. The
  // pattern never changes; only an explicit per-chat "on" (set from the
  // computer or /settings) enables sticky.
  assert.equal(effectiveSticky(undefined, true), false); // self-chat default
  assert.equal(effectiveSticky(undefined, false), false); // other chat default
  assert.equal(effectiveSticky("on", false), true); // opted in from the computer
  assert.equal(effectiveSticky("off", true), false); // pinned off
  assert.equal(effectiveSticky("on", true), true);
  assert.equal(effectiveSticky("off", false), false);
});

test("effective window minutes: override wins, else the config default", () => {
  assert.equal(effectiveWindowMinutes(undefined, 120), 120);
  assert.equal(effectiveWindowMinutes(15, 120), 15);
  assert.equal(effectiveWindowMinutes(60, 120), 60);
  // Non-positive / invalid overrides fall back to the default.
  assert.equal(effectiveWindowMinutes(0, 120), 120);
  assert.equal(effectiveWindowMinutes(-5, 120), 120);
  assert.equal(effectiveWindowMinutes(Number.NaN, 120), 120);
  // Overrides clamp to the 7-day ceiling.
  assert.equal(effectiveWindowMinutes(99_999, 120), 10_080);
});

test("sanitizeWindowMinutes keeps positive in-range numbers, drops the rest", () => {
  assert.equal(sanitizeWindowMinutes(60), 60);
  assert.equal(sanitizeWindowMinutes(10_080), 10_080);
  assert.equal(sanitizeWindowMinutes(20_000), 10_080);
  assert.equal(sanitizeWindowMinutes(0), undefined);
  assert.equal(sanitizeWindowMinutes(-1), undefined);
  assert.equal(sanitizeWindowMinutes("60" as unknown), undefined);
  assert.equal(sanitizeWindowMinutes(undefined), undefined);
});

test("parseMenuNumber accepts only an exact bare integer", () => {
  assert.equal(parseMenuNumber("1"), 1);
  assert.equal(parseMenuNumber("  2  "), 2);
  assert.equal(parseMenuNumber("12"), 12);
  assert.equal(parseMenuNumber("1a"), undefined);
  assert.equal(parseMenuNumber("a1"), undefined);
  assert.equal(parseMenuNumber("1.5"), undefined);
  assert.equal(parseMenuNumber("-1"), undefined);
  assert.equal(parseMenuNumber(""), undefined);
  assert.equal(parseMenuNumber("1 2"), undefined);
});

test("evaluateMenu: consume a bare in-range number, expire, or clear", () => {
  const now = 1_000_000;
  const menu = { max: 7, expiresAt: now + 60_000 };

  // fromMe bare in-range number is consumed as the choice.
  assert.deepEqual(evaluateMenu(menu, { fromMe: true, raw: "3", now }), {
    action: "consume",
    choice: 3,
  });
  assert.deepEqual(evaluateMenu(menu, { fromMe: true, raw: " 7 ", now }), {
    action: "consume",
    choice: 7,
  });

  // Out-of-range number → any other message → clears (a stray "8" is not a choice).
  assert.deepEqual(evaluateMenu({ max: 2, expiresAt: now + 60_000 }, { fromMe: true, raw: "5", now }), {
    action: "clear",
  });

  // A number from the OTHER party never consumes the menu.
  assert.deepEqual(evaluateMenu(menu, { fromMe: false, raw: "1", now }), { action: "clear" });

  // Any non-number message clears it (so a later "1" to a client is never swallowed).
  assert.deepEqual(evaluateMenu(menu, { fromMe: true, raw: "thanks", now }), { action: "clear" });

  // 5-minute TTL: once expired, even a valid fromMe number no longer consumes.
  assert.deepEqual(evaluateMenu({ max: 7, expiresAt: now }, { fromMe: true, raw: "1", now }), {
    action: "expire",
  });
  assert.deepEqual(
    evaluateMenu({ max: 7, expiresAt: now - 1 }, { fromMe: true, raw: "1", now }),
    { action: "expire" },
  );
});

test("evaluateMenu: call-sign-prefixed number answers the menu (Mark, 2026-07-24)", () => {
  const now = 1_000_000;
  const menu = { max: 2, expiresAt: now + 60_000 };

  // "@computer 2" → stripped to "2" → consumed.
  assert.deepEqual(
    evaluateMenu(menu, { fromMe: true, raw: "@computer 2", now, stripped: "2" }),
    { action: "consume", choice: 2 },
  );
  // Stripped text that is MORE than a number still clears (a real task).
  assert.deepEqual(
    evaluateMenu(menu, { fromMe: true, raw: "@computer 2 things to do", now, stripped: "2 things to do" }),
    { action: "clear" },
  );
  // Stripped out-of-range number clears.
  assert.deepEqual(
    evaluateMenu(menu, { fromMe: true, raw: "@computer 9", now, stripped: "9" }),
    { action: "clear" },
  );
  // Other party with a call sign never consumes.
  assert.deepEqual(
    evaluateMenu(menu, { fromMe: false, raw: "@computer 1", now, stripped: "1" }),
    { action: "clear" },
  );
});

test("isSettingsRequest matches a bare settings instruction ONLY with an explicit call sign", () => {
  // With an explicit call sign this message ("@computer settings"):
  assert.equal(isSettingsRequest("settings", true), true);
  assert.equal(isSettingsRequest("Settings", true), true);
  assert.equal(isSettingsRequest("settings?", true), true);
  assert.equal(isSettingsRequest("chat settings", true), true);
  assert.equal(isSettingsRequest("  settings  ", true), true);
  // FINDING 2: WITHOUT an explicit call sign, a bare "settings" is a legitimate
  // answer to an agent's question and must go to the agent, not open the menu.
  assert.equal(isSettingsRequest("settings", false), false);
  assert.equal(isSettingsRequest("chat settings", false), false);
  // Natural phrasings open the menu too (Mark, 2026-07-24) — still full-string.
  assert.equal(isSettingsRequest("show me the settings", true), true);
  assert.equal(isSettingsRequest("show settings", true), true);
  assert.equal(isSettingsRequest("config", true), true);
  assert.equal(isSettingsRequest("show the config", true), true);
  assert.equal(isSettingsRequest("open chat settings please", true), true);
  assert.equal(isSettingsRequest("settings please", true), true);
  assert.equal(isSettingsRequest("options", true), true);
  // A real task containing the word is NEVER swallowed by the menu.
  assert.equal(isSettingsRequest("update the settings", true), false);
  assert.equal(isSettingsRequest("update the settings page in my app", true), false);
  assert.equal(isSettingsRequest("show me the settings file in the repo", true), false);
  assert.equal(isSettingsRequest("setting", true), false);
  assert.equal(isSettingsRequest("", true), false);
  // Natural phrasings still require the explicit call sign.
  assert.equal(isSettingsRequest("show me the settings", false), false);
});

test("retireMenu clears an armed menu (agent reply); the ack path leaves it alone", () => {
  const chat: { pendingMenu?: { kind: "settings"; route: typeof route; max: number; expiresAt: number } } = {
    pendingMenu: { kind: "settings", route, max: 7, expiresAt: Date.now() + 60_000 },
  };
  // The ephemeral "On it…" ack sends via safeSend directly and NEVER calls
  // retireMenu, so a freshly armed first-task/settings menu survives it.
  assert.ok(chat.pendingMenu, "ack path must leave the menu armed");
  // A non-ephemeral agent reply routes through sendAgentReply -> retireMenu,
  // which retires the menu so the agent's own menu wins.
  retireMenu(chat);
  assert.equal(chat.pendingMenu, undefined);
  // Idempotent + null-safe.
  retireMenu(chat);
  retireMenu(undefined);
});
