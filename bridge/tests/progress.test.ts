import "./helpers/test-home.js"; // must precede any src/config.js importer
import assert from "node:assert/strict";
import test from "node:test";

import { ProgressReporter } from "../src/progress.js";
import { ephemeralSendBlocked } from "../src/outbound.js";
import type { ProgressEvent } from "../src/providers.js";

const tool = (summary: string): ProgressEvent => ({ kind: "tool", summary });

/**
 * A minimal single-timer fake clock. ProgressReporter only ever arms one timer
 * at a time, so we track just the latest pending callback and fire it on demand
 * (simulating `intervalMs` elapsing).
 */
function makeClock() {
  let pending: { id: number; fn: () => void } | undefined;
  let seq = 0;
  return {
    timers: {
      setTimeout(fn: () => void): number {
        pending = { id: ++seq, fn };
        return pending.id;
      },
      clearTimeout(id: number): void {
        if (pending?.id === id) pending = undefined;
      },
    },
    hasPending(): boolean {
      return pending !== undefined;
    },
    fire(): void {
      const p = pending;
      pending = undefined;
      p?.fn();
    },
  };
}

test("first push arms a timer but does not send; fire flushes the coalesced trail", () => {
  const sends: string[] = [];
  const clock = makeClock();
  const r = new ProgressReporter(async (t) => void sends.push(t), 15_000, 8, clock.timers);

  r.push(tool("→ Read: a.ts"));
  assert.equal(sends.length, 0, "no immediate send on first push");
  assert.ok(clock.hasPending(), "first push armed a timer");

  r.push(tool("→ Read: a.ts")); // consecutive duplicate — deduped
  r.push(tool("→ Bash: ls"));

  clock.fire();
  assert.deepEqual(sends, ["⏳ → Read: a.ts · → Bash: ls — 2 steps · 0s"]);
});

test("trail keeps the last 6 summaries and reports overflow as (+N more)", () => {
  const sends: string[] = [];
  const clock = makeClock();
  const r = new ProgressReporter(async (t) => void sends.push(t), 15_000, 8, clock.timers);

  for (const s of ["a", "b", "c", "d", "e", "f", "g", "h"]) r.push(tool(s));
  clock.fire();

  assert.deepEqual(sends, ["⏳ f · g · h — 8 steps · 0s"]);
});

test("one send per interval under a push flood; goes silent after maxUpdates", () => {
  const sends: string[] = [];
  const clock = makeClock();
  const r = new ProgressReporter(async (t) => void sends.push(t), 15_000, 2, clock.timers);

  r.push(tool("x1"));
  clock.fire(); // update 1
  r.push(tool("x2"));
  clock.fire(); // update 2 (budget now spent)
  r.push(tool("x3"));
  assert.ok(!clock.hasPending(), "no further timer once maxUpdates is reached");
  clock.fire(); // no-op

  assert.deepEqual(sends, ["⏳ x1 — 1 step · 0s", "⏳ x1 · x2 — 2 steps · 0s"]);
});

test("stop() cancels a pending flush — no send fires afterwards", () => {
  const sends: string[] = [];
  const clock = makeClock();
  const r = new ProgressReporter(async (t) => void sends.push(t), 15_000, 8, clock.timers);

  r.push(tool("x"));
  assert.ok(clock.hasPending());
  r.stop();
  assert.ok(!clock.hasPending(), "stop cleared the armed timer");
  clock.fire(); // nothing pending
  assert.equal(sends.length, 0);
});

test("intervalMs=0 is fully inert — push/stop arm nothing and send nothing", () => {
  const sends: string[] = [];
  const clock = makeClock();
  const r = new ProgressReporter(async (t) => void sends.push(t), 0, 8, clock.timers);

  r.push(tool("x"));
  assert.ok(!clock.hasPending(), "no timer armed when disabled");
  r.stop();
  clock.fire();
  assert.equal(sends.length, 0);
});

// ── Editing channel (the anchor bubble) ─────────────────────────────────────

/** Let the send promise and its .then(statusId capture) settle. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

interface FakeChannel {
  sends: string[];
  edits: Array<{ id: string; text: string }>;
  removes: string[];
}

function editableChannel(result: unknown, into: FakeChannel) {
  return {
    send: async (text: string) => {
      into.sends.push(text);
      return result;
    },
    edit: async (id: string, text: string) => {
      into.edits.push({ id, text });
      return true;
    },
    remove: async (id: string) => {
      into.removes.push(id);
      return true;
    },
  };
}

test("statusId is captured from the send result; later fires EDIT that bubble", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    editableChannel({ delivered: true, ids: ["m1"], sentIds: ["m1"] }, ch),
    15_000,
    8,
    clock.timers,
  );

  r.push(tool("→ Read: a.ts"));
  clock.fire();
  await flush();
  assert.deepEqual(ch.sends, ["⏳ → Read: a.ts — 1 step · 0s"]);

  r.push(tool("→ Bash: ls"));
  clock.fire();
  await flush();
  assert.equal(ch.sends.length, 1, "one bubble only — no message per tick");
  assert.deepEqual(ch.edits, [{ id: "m1", text: "⏳ → Read: a.ts · → Bash: ls — 2 steps · 0s" }]);
});

test("a send that only pre-generated an id still anchors on it", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    editableChannel({ delivered: true, ids: ["m9"], sentIds: [] }, ch),
    15_000,
    8,
    clock.timers,
  );

  r.push(tool("x"));
  clock.fire();
  await flush();
  r.push(tool("y"));
  clock.fire();
  await flush();
  assert.equal(ch.edits[0]?.id, "m9");
});

test("no id in the send result means no anchor — it keeps sending", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    editableChannel({ delivered: false, ids: [], sentIds: [] }, ch),
    15_000,
    8,
    clock.timers,
  );

  r.push(tool("x"));
  clock.fire();
  await flush();
  r.push(tool("y"));
  clock.fire();
  await flush();
  assert.equal(ch.sends.length, 2);
  assert.deepEqual(ch.edits, []);
});

test("stop() removes the anchor; stop(text) collapses it with an edit instead", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    editableChannel({ delivered: true, ids: ["m1"], sentIds: ["m1"] }, ch),
    15_000,
    8,
    clock.timers,
  );
  r.push(tool("x"));
  clock.fire();
  await flush();

  r.stop();
  assert.deepEqual(ch.removes, ["m1"]);
  assert.deepEqual(ch.edits, []);

  const ch2: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock2 = makeClock();
  const r2 = new ProgressReporter(
    editableChannel({ delivered: true, ids: ["m2"], sentIds: ["m2"] }, ch2),
    15_000,
    8,
    clock2.timers,
  );
  r2.push(tool("x"));
  clock2.fire();
  await flush();

  r2.stop(r2.collapsedLine("✔"));
  assert.deepEqual(ch2.removes, []);
  assert.equal(ch2.edits.length, 1);
  assert.equal(ch2.edits[0].id, "m2");
  assert.match(ch2.edits[0].text, /^✔ 1 step · 0s$/);

  // Idempotent: the anchor is released on the first stop.
  r2.stop(r2.collapsedLine("✔"));
  assert.equal(ch2.edits.length, 1);
});

test("stop(text) on a channel that cannot edit falls back to removing the bubble", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    {
      send: async (text: string) => {
        ch.sends.push(text);
        return { delivered: true, ids: ["m1"], sentIds: ["m1"] };
      },
      remove: async (id: string) => {
        ch.removes.push(id);
        return true;
      },
    },
    15_000,
    8,
    clock.timers,
  );
  r.push(tool("x"));
  clock.fire();
  await flush();

  r.stop("✔ 1 step · 0s");
  assert.deepEqual(ch.removes, ["m1"]); // never left showing a stale "⏳ …"
});

test("an editing channel is not capped by maxUpdates — one bubble cannot spam", async () => {
  const ch: FakeChannel = { sends: [], edits: [], removes: [] };
  const clock = makeClock();
  const r = new ProgressReporter(
    editableChannel({ delivered: true, ids: ["m1"], sentIds: ["m1"] }, ch),
    15_000,
    1, // would have gone silent after the very first line on a send-only channel
    clock.timers,
  );

  for (const s of ["a", "b", "c", "d"]) {
    r.push(tool(s));
    clock.fire();
    await flush();
  }
  assert.equal(ch.sends.length, 1);
  assert.equal(ch.edits.length, 3);
  assert.match(ch.edits[2].text, /— 4 steps/);
});

test("collapsedLine counts every step, including trail overflow", () => {
  const r = new ProgressReporter(async () => undefined, 15_000, 8);
  for (const s of ["a", "b", "c", "d", "e"]) r.push(tool(s));
  assert.match(r.collapsedLine("✔"), /^✔ 5 steps · \d+s$/);
  r.stop();
});

test("ephemeralSendBlocked truth table", () => {
  // Allowed only when connected, not logged out, and no durable sends queued.
  assert.equal(ephemeralSendBlocked(true, false, false), false);
  // Blocked when disconnected.
  assert.equal(ephemeralSendBlocked(false, false, false), true);
  // Blocked when logged out.
  assert.equal(ephemeralSendBlocked(true, true, false), true);
  // Blocked when this jid already has durable sends queued (per-jid FIFO).
  assert.equal(ephemeralSendBlocked(true, false, true), true);
});
