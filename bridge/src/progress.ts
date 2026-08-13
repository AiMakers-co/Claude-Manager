import type { ProgressEvent } from "./providers.js";

/**
 * Live-status progress (Mark, 2026-07-25, "option D"): ONE status bubble per
 * task, edited in place as stages pass, deleted when the real reply lands —
 * instead of a trail of ⏳ spam messages. Still quiet on quick turns: the
 * FIRST push arms a timer for `intervalMs`, so a turn finishing inside the
 * interval produces zero noise. `stop()` deletes the bubble; `stop(text)`
 * collapses it to one final line instead (background jobs, whose result lands
 * as its own separate message). `intervalMs === 0` makes it inert.
 *
 * The channel is send/edit/remove; a bare function is accepted as send-only
 * (legacy callers) — then every fire sends a new message as before, and
 * `maxUpdates` caps that trail. An EDITING channel rewrites the one bubble, so
 * there is no trail to cap and the budget is effectively unlimited (steps keep
 * accumulating for snapshot/summary either way).
 */
interface ReporterTimers {
  setTimeout: (fn: () => void, ms: number) => any;
  clearTimeout: (handle: any) => void;
}

export interface ProgressChannel {
  send: (text: string) => Promise<unknown>;
  edit?: (id: string, text: string) => Promise<boolean>;
  remove?: (id: string) => Promise<boolean>;
}

/**
 * The anchor message id a send result carries, if any. safeSend returns a
 * SendResult; `sentIds` is what actually went out on the live socket, `ids` the
 * pre-generated fallback. Anything else yields undefined (legacy send-only
 * channels resolve void).
 */
export function anchorIdFrom(result: unknown): string | undefined {
  const r = result as { sentIds?: unknown[]; ids?: unknown[] } | undefined;
  const id = r?.sentIds?.[0] ?? r?.ids?.[0];
  return typeof id === "string" && id ? id : undefined;
}

/** Steps shown in the live line; full step log capped for summaries. */
const LIVE_TAIL = 3;
const MAX_STEPS = 40;

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

export class ProgressReporter {
  private steps: string[] = [];
  private overflow = 0;
  private dirty = false;
  private updates = 0;
  private timer: any;
  private stopped = false;
  private statusId: string | undefined;
  private readonly startedAt = Date.now();
  private readonly channel: ProgressChannel;
  /** maxUpdates, or unlimited when the channel edits one bubble in place. */
  private readonly budget: number;

  constructor(
    channel: ProgressChannel | ((text: string) => Promise<unknown>),
    private readonly intervalMs: number,
    maxUpdates: number,
    private readonly timers: ReporterTimers = globalThis,
  ) {
    this.channel = typeof channel === "function" ? { send: channel } : channel;
    this.budget = this.channel.edit ? Number.POSITIVE_INFINITY : maxUpdates;
  }

  push(ev: ProgressEvent): void {
    if (this.intervalMs === 0 || this.stopped) return;
    // Dedupe consecutive identical summaries (a run often repeats a tool line).
    if (this.steps[this.steps.length - 1] !== ev.summary) {
      this.steps.push(ev.summary);
      while (this.steps.length > MAX_STEPS) {
        this.steps.shift();
        this.overflow++;
      }
      this.dirty = true;
    }
    if (!this.timer && this.updates < this.budget) {
      this.timer = this.timers.setTimeout(() => this.fire(), this.intervalMs);
      this.timer?.unref?.();
    }
  }

  /** Live one-liner for the bubble and for on-demand "what are you doing". */
  statusLine(): string {
    const tail = this.steps.slice(-LIVE_TAIL).join(" · ") || "working";
    const n = this.steps.length + this.overflow;
    return `⏳ ${tail} — ${n} step${n === 1 ? "" : "s"} · ${fmtElapsed(Date.now() - this.startedAt)}`;
  }

  snapshot(): { steps: number; line: string; startedAt: number } {
    return { steps: this.steps.length + this.overflow, line: this.statusLine(), startedAt: this.startedAt };
  }

  /** Compact what-I-did line for the transcript store; empty if trivial. */
  summaryLine(): string {
    if (this.steps.length === 0) return "";
    const uniq: string[] = [];
    for (const s of this.steps) if (uniq[uniq.length - 1] !== s && !uniq.includes(s)) uniq.push(s);
    const shown = uniq.slice(0, 6).join(" · ");
    const extra = this.steps.length + this.overflow - Math.min(uniq.length, 6);
    return `worked ${fmtElapsed(Date.now() - this.startedAt)}: ${shown}${extra > 0 ? ` (+${extra} more steps)` : ""}`;
  }

  private fire(): void {
    this.timer = undefined;
    if (this.stopped || !this.dirty) return;
    if (this.updates >= this.budget) return;
    this.updates++;
    this.dirty = false;
    const text = this.statusLine();
    try {
      if (this.statusId && this.channel.edit) {
        void this.channel.edit(this.statusId, text).catch?.(() => {});
      } else {
        const p = this.channel.send(text);
        if (p && typeof (p as any).then === "function") {
          (p as Promise<any>)
            .then((r) => {
              const id = anchorIdFrom(r);
              // A bubble whose send lands after stop() is NOT adopted — the run
              // is over, so nothing here would ever act on it again; disposing
              // of it belongs to whoever owns the channel.
              if (id && !this.stopped) this.statusId = id;
            })
            .catch(() => {});
        }
      }
    } catch {
      /* fire-and-forget: a broken send must never break the run */
    }
    // Re-arm so later steps keep the bubble fresh without a new push needing
    // to land first (edits are cheap; cadence stays >= intervalMs).
    if (this.updates < this.budget && !this.stopped) {
      this.timer = this.timers.setTimeout(() => this.fire(), this.intervalMs);
      this.timer?.unref?.();
    }
  }

  /** One-line receipt for a finished run: `✔ 15 steps · 2m54s`. */
  collapsedLine(glyph: string): string {
    const n = this.steps.length + this.overflow;
    return `${glyph} ${n} step${n === 1 ? "" : "s"} · ${fmtElapsed(Date.now() - this.startedAt)}`;
  }

  /**
   * End the rail. Without `finalText` the bubble is DELETED — the real reply is
   * about to land in its place (inline turns). With `finalText` it is EDITED
   * down to that single line instead: a background job's result arrives as its
   * own message later, so the rail leaves a receipt rather than vanishing.
   * Idempotent — the anchor is released on the first call.
   */
  stop(finalText?: string): void {
    this.stopped = true;
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    const id = this.statusId;
    if (!id) return;
    this.statusId = undefined;
    if (finalText !== undefined && this.channel.edit) {
      void this.channel.edit(id, finalText).catch?.(() => {});
      return;
    }
    // No edit channel: deleting beats leaving a stale "⏳ …" behind.
    if (this.channel.remove) void this.channel.remove(id).catch?.(() => {});
  }
}
