/**
 * Outbox delivery policy for cross-surface turns (Phase 3 of the bridge merge
 * plan — blind-spot #3 in the plan's risk register).
 *
 * Background: since 2026-07-18, a task's outbox files flush to the chat that
 * REQUESTED the task — including third-party/client chats. That is Mark's
 * explicit call for turns he typed in WhatsApp himself. But a turn injected
 * from another surface (the AI Ops notch / dashboard "respond" path) was NOT
 * typed in that chat: whatever files the agent drops in its outbox must NEVER
 * ship to a third party on the strength of a notch click. Those files
 * redirect to Mark's own self-chat instead.
 *
 * This module is the pure decision layer; `deliverTaskOutbox` in index.ts is
 * the single consumer (wired at the absorption point — see LANES.md). Until
 * that wiring lands, the AI Ops server keeps its 409 on
 * `/api/live/:sid/respond` for bridge-tagged sessions, so no notch-originated
 * turn can reach a bridge chat at all — the rule here is the release gate for
 * lifting that 409.
 */

/** Where a turn was injected from. Anything unknown is treated as "whatsapp"
 *  (the user really typed it in the chat) ONLY when it genuinely came off the
 *  socket — injectors must stamp their origin explicitly. */
export type TurnOrigin = "whatsapp" | "notch";

/** Parse an origin stamp (e.g. the AIOPS_TURN_ORIGIN env var of an injected
 *  turn). Unknown/absent values mean the chat's own socket: "whatsapp". */
export function parseTurnOrigin(raw: string | undefined | null): TurnOrigin {
  return raw?.trim().toLowerCase() === "notch" ? "notch" : "whatsapp";
}

export interface OutboxTargetOpts {
  /** Delivery mode deliverTaskOutbox already distinguishes. */
  mode: "group" | "mention";
  /** The chat the task belongs to (where the reply text goes). */
  requestJid: string;
  /** Mark's own self-chat jid (normalized), when known. */
  selfJid?: string;
  /** Where the TURN was injected from. */
  turnOrigin?: TurnOrigin;
}

export interface OutboxTargetDecision {
  /**
   * Chat to flush the outbox files to. `undefined` means HOLD the files
   * (orphan them under outbox/.orphaned) — deliverable to no chat right now.
   */
  target?: string;
  /** True when files are NOT going to the requesting chat. */
  redirected: boolean;
  /** Set when the notch-origin rule made the decision. */
  reason?: "notch-origin";
}

/**
 * Decide where a finished task's outbox files may flush.
 *
 *  - whatsapp-origin turns: unchanged — files follow the requesting chat
 *    (group mode to the group, mention mode to the chat the mention was
 *    typed in, per Mark's 2026-07-18 rule).
 *  - notch-origin turns: files go to Mark's self-chat ONLY. If the self-chat
 *    jid is unknown, the files are HELD (never "fall back" to the requesting
 *    chat — that would be the exact leak this rule exists to prevent).
 */
export function outboxFileTarget(o: OutboxTargetOpts): OutboxTargetDecision {
  if (o.turnOrigin === "notch") {
    if (!o.selfJid) return { redirected: true, reason: "notch-origin" };
    return {
      target: o.selfJid,
      redirected: o.selfJid !== o.requestJid,
      reason: "notch-origin",
    };
  }
  return { target: o.requestJid, redirected: false };
}
