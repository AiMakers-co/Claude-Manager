import assert from "node:assert/strict";
import test from "node:test";

import {
  claimMentionSession,
  getMentionSession,
  matchMention,
  mentionSessionKey,
  migrateLegacySessionKeys,
  parseMentionRouteEntry,
  stripMentionToken,
} from "../src/mentions.js";

const routes = [
  { trigger: "@computer", provider: "claude" },
  { trigger: "@codex", provider: "codex", model: "gpt-5.6" },
];

test("matches configured mention tokens without matching substrings", () => {
  assert.equal(matchMention("please use @codex for this", routes)?.provider, "codex");
  assert.equal(matchMention("please use @codex for this", routes)?.model, "gpt-5.6");
  assert.equal(matchMention("@computer: take a look", routes)?.provider, "claude");
  assert.equal(matchMention("@computer; please check this chat", routes)?.provider, "claude");
  assert.equal(matchMention("email support@computerstore.com", routes), undefined);
  assert.equal(matchMention("see @codex.com", routes), undefined);
});

test("parses legacy and per-call-sign model routes", () => {
  const providers = new Set(["claude", "codex", "gemini", "grok"]);
  assert.deepEqual(parseMentionRouteEntry("@computer:claude", providers), {
    route: { trigger: "@computer", provider: "claude" },
  });
  assert.deepEqual(parseMentionRouteEntry("@codex:codex:gpt-5.6", providers), {
    route: { trigger: "@codex", provider: "codex", model: "gpt-5.6" },
  });
  assert.deepEqual(
    parseMentionRouteEntry("@ops:urgent:codex:openai:gpt-5.6", providers),
    {
      route: {
        trigger: "@ops:urgent",
        provider: "codex",
        model: "openai:gpt-5.6",
      },
    },
  );
  assert.deepEqual(parseMentionRouteEntry("@review:bogus:model-x", providers), {
    error: "unknown-provider",
    provider: "bogus",
  });
});

test("session keys are provider-scoped: lanes share, providers isolate", () => {
  const codex = { trigger: "@codex", provider: "codex" };
  const reviewer = { trigger: "@review", provider: "codex" };

  // Trigger and model never split the session; the provider does.
  assert.equal(mentionSessionKey(codex), "codex");
  assert.equal(mentionSessionKey(reviewer), mentionSessionKey(codex));
  assert.equal(mentionSessionKey({ ...codex, model: "another-model" }), "codex");
  assert.notEqual(mentionSessionKey({ ...codex, provider: "claude" }), "codex");

  // The mention lane reads the SAME session a plain group task would use —
  // a bare follow-up after "@codex do X" must land in that conversation.
  const sessions: Record<string, string> = { codex: "provider-thread" };
  assert.equal(getMentionSession(sessions, codex).sessionId, "provider-thread");
  assert.equal(claimMentionSession(sessions, codex).sessionId, "provider-thread");
  assert.equal(sessions.codex, "provider-thread"); // read, never moved
});

test("claiming migrates leftover legacy call-sign-scoped sessions", () => {
  const sessions: Record<string, string> = {
    "mention:codex:@codex": "codex-thread",
    "mention:claude:@computer": "claude-thread",
  };
  const claimed = claimMentionSession(sessions, { trigger: "@codex", provider: "codex" });
  assert.equal(claimed.key, "codex");
  assert.equal(claimed.sessionId, "codex-thread");
  assert.equal(claimed.migratedLegacy, true);
  // The whole map converges in one pass — no mention-scoped keys survive.
  assert.deepEqual(sessions, { codex: "codex-thread", claude: "claude-thread" });
});

test("legacy migration: the mention session wins over the stale plain session", () => {
  // The real 2026-07-23 case: the conversation lived in the mention lane
  // while the plain lane held a stale context-free session.
  const sessions: Record<string, string> = {
    "mention:claude:@computer": "real-conversation",
    "mention:claude:@other": "secondary",
    claude: "stale-plain",
    codex: "untouched",
  };
  const laneGenerations: Record<string, number> = {
    "mention:claude:@computer": 3,
    claude: 1,
  };
  assert.equal(migrateLegacySessionKeys(sessions, laneGenerations), true);
  // "@computer" is preferred when several mention keys exist for one provider.
  assert.deepEqual(sessions, { claude: "real-conversation", codex: "untouched" });
  // Lane epochs merge by max so resets from either legacy lane stay honored.
  assert.deepEqual(laneGenerations, { claude: 3 });
  // Already-migrated state is a no-op.
  assert.equal(migrateLegacySessionKeys(sessions, laneGenerations), false);
});

test("ordinary-chat matching requires the trigger to lead the message", () => {
  assert.equal(
    matchMention("  @codex are you there?", routes, { leadingOnly: true })?.provider,
    "codex",
  );
  assert.equal(
    matchMention("Nora: Directed at @codex, not me", routes, { leadingOnly: true }),
    undefined,
  );
  assert.equal(
    matchMention("please use @codex for this", routes, { leadingOnly: true }),
    undefined,
  );
  // Dedicated command groups intentionally retain anywhere-token selection.
  assert.equal(matchMention("please use @codex for this", routes)?.provider, "codex");
});

test("a command-group provider selector preserves instructions on both sides", () => {
  const suffix = "Deploy the app using @codex";
  const suffixMatch = matchMention(suffix, routes);
  assert.ok(suffixMatch);
  assert.equal(stripMentionToken(suffix, suffixMatch), "Deploy the app using");

  const middle = "Use project X, then @codex fix the bug";
  const middleMatch = matchMention(middle, routes);
  assert.ok(middleMatch);
  assert.equal(stripMentionToken(middle, middleMatch), "Use project X, then fix the bug");

  const prefix = "@codex: inspect the logs";
  const prefixMatch = matchMention(prefix, routes);
  assert.ok(prefixMatch);
  assert.equal(stripMentionToken(prefix, prefixMatch), "inspect the logs");
});

test("ordinary chats now match the trigger anywhere and keep both sides (Change 1)", () => {
  // With leadingOnly dropped, the ordinary-chat path finds a mid-message
  // trigger and stripMentionToken keeps the task text on BOTH sides —
  // "book flights @computer for monday" -> "book flights for monday".
  const raw = "book flights @computer for monday";
  const match = matchMention(raw, routes); // no leadingOnly (ordinary chat)
  assert.ok(match);
  assert.equal(match.provider, "claude");
  assert.equal(stripMentionToken(raw, match), "book flights for monday");

  // A truly bare call sign strips to nothing (detected as an empty instruction).
  const bare = matchMention("@computer", routes);
  assert.ok(bare);
  assert.equal(stripMentionToken("@computer", bare), "");

  // Text before the trigger, nothing after, still yields a task.
  const before = matchMention("check the deploy @computer", routes);
  assert.ok(before);
  assert.equal(stripMentionToken("check the deploy @computer", before), "check the deploy");
});
