import type { ProgressEvent } from "./providers.js";

/**
 * Live-status progress (Mark, 2026-07-25, "option D"): ONE status bubble per
 * task, edited in place as stages pass, deleted when the real reply lands —
 * instead of a trail of ⏳ spam messages. Still quiet on quick turns: the
 * FIRST push arms a timer for `intervalMs`, so a turn finishing inside the
 * interval produces zero noise. After `maxUpdates` fires it stops updating
 * the bubble (steps keep accumulating for snapshot/summary). `stop()` deletes
 * the bubble. `intervalMs === 0` makes it inert.
 *
 * The channel is send/edit/remove; a bare function is accepted as send-only
 * (legacy callers) — then every fire sends a new message as before.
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

  constructor(
    channel: ProgressChannel | ((text: string) => Promise<unknown>),
    private readonly intervalMs: number,
    private readonly maxUpdates: number,
    private readonly timers: ReporterTimers = globalThis,
  ) {
    this.channel = typeof channel === "function" ? { send: channel } : channel;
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
    if (!this.timer && this.updates < this.maxUpdates) {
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
    if (this.updates >= this.maxUpdates) return;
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
              const id = r?.sentIds?.[0] ?? r?.ids?.[0];
              if (typeof id === "string" && id) this.statusId = id;
            })
            .catch(() => {});
        }
      }
    } catch {
      /* fire-and-forget: a broken send must never break the run */
    }
    // Re-arm so later steps keep the bubble fresh without a new push needing
    // to land first (edits are cheap; cadence stays >= intervalMs).
    if (this.updates < this.maxUpdates && !this.stopped) {
      this.timer = this.timers.setTimeout(() => this.fire(), this.intervalMs);
      this.timer?.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    // Collapse the bubble — the real reply is about to land.
    if (this.statusId && this.channel.remove) {
      void this.channel.remove(this.statusId).catch?.(() => {});
      this.statusId = undefined;
    }
  }
}
